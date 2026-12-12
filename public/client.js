// ============================================================
// CLIENT.JS
// ============================================================

// Default Socket.IO behaviour starts on slow HTTP long-polling and
// only upgrades to a WebSocket afterwards - that handshake is what
// makes joining feel slow even though the click itself is instant.
// Asking for websocket first (falling back to polling only if a
// network/proxy blocks it) skips that wait on almost every setup.
const socket = io({
    transports: ["websocket", "polling"]
});

// The public URL this app is deployed at. Invite links, and anything
// else meant to be opened on a different device, always point here
// instead of window.location.origin - which would be
// "http://localhost:####" while testing locally, a link that's
// useless to whoever actually receives it.
const PUBLIC_SITE_URL = "https://ads-1-z5vy.onrender.com";

// ============================================================
// PHONE FIX: RESILIENT CAMERA / MIC REQUESTS (added)
// Phones are stricter than laptops: a mic/camera request that is
// too specific, or made while the camera is still being released,
// fails there even though it works on a laptop. Every existing
// navigator.mediaDevices.getUserMedia() call in this file now goes
// through this wrapper, which retries once if the device was busy
// and then tries plain constraints. Permission errors are never
// retried, and "exact" requests are left alone so the call code's
// own echo-cancellation fallback keeps working as before.
// ============================================================
(function installResilientGetUserMedia() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") return;
    if (navigator.mediaDevices.__resilient) return;
    const md = navigator.mediaDevices;
    const original = md.getUserMedia.bind(md);
    const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
    const hasExact = (value) =>
        !!value && typeof value === "object" &&
        Object.keys(value).some(key => key === "exact" || hasExact(value[key]));
    md.getUserMedia = async function (constraints) {
        try {
            return await original(constraints);
        } catch (firstError) {
            let error = firstError;
            window.lastMediaError = error;
            const name = error && error.name;
            // the person (or the phone) said no - retrying can't help
            if (
                name === "NotAllowedError" || name === "PermissionDeniedError" ||
                name === "SecurityError" || name === "NotFoundError"
            ) throw error;
            // camera/mic still held by another app or a previous stream
            if (name === "NotReadableError" || name === "AbortError") {
                await sleep(700);
                try {
                    return await original(constraints);
                } catch (secondError) {
                    error = secondError;
                    window.lastMediaError = error;
                }
            }
            // callers that asked for "exact" handle their own fallback
            if (hasExact(constraints)) throw error;
            // last attempt: the plainest possible request
            const plain = {};
            if (constraints && constraints.audio) plain.audio = true;
            if (constraints && constraints.video) plain.video = true;
            if (!plain.audio && !plain.video) throw error;
            try {
                return await original(plain);
            } catch (thirdError) {
                window.lastMediaError = thirdError;
                throw error;
            }
        }
    };
    md.__resilient = true;
})();

// ============================================================
// THEME (light / dark) - WhatsApp Settings > Chats > Theme
// ============================================================

function setAppTheme(theme) {
    document.documentElement.dataset.theme = theme === "dark" ? "dark" : "light";
    try { localStorage.setItem("nodi-theme", document.documentElement.dataset.theme); } catch (e) {}
}

(function initAppTheme() {
    let saved = null;
    try { saved = localStorage.getItem("nodi-theme"); } catch (e) {}
    setAppTheme(saved || "light");
})();

// ============================================================
// SERVICE WORKER + PUSH NOTIFICATIONS
// Lets the phone show a notification (new message, incoming
// call) even when this tab isn't open/focused. Registering the
// worker just makes push possible; actually subscribing (which
// triggers the permission prompt) only happens once the user
// has joined the chat - see setupPushNotifications() below.
// ============================================================

if ("serviceWorker" in navigator) {
    window.addEventListener("load", () => {
        navigator.serviceWorker
            .register("/sw.js")
            .catch(error => console.error("Service worker registration failed:", error));
    });
}

function urlBase64ToUint8Array(base64String) {

    const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
    const rawData = atob(base64);
    const output = new Uint8Array(rawData.length);

    for (let i = 0; i < rawData.length; i++) {
        output[i] = rawData.charCodeAt(i);
    }

    return output;
}

async function setupPushNotifications() {

    if (!("serviceWorker" in navigator) || !("PushManager" in window)) return;
    if (Notification.permission === "denied") return;

    try {

        const keyRes = await fetch("/api/push/vapid-public-key");
        const { enabled, publicKey } = await keyRes.json();
        if (!enabled) return;

        const permission =
            Notification.permission === "granted"
                ? "granted"
                : await Notification.requestPermission();

        if (permission !== "granted") return;

        const registration = await navigator.serviceWorker.ready;

        let subscription = await registration.pushManager.getSubscription();

        if (!subscription) {
            subscription = await registration.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: urlBase64ToUint8Array(publicKey)
            });
        }

        socket.emit("push-subscribe", subscription.toJSON());

    } catch (error) {
        console.error("Push subscription failed:", error);
    }
}

// routes a tap on a background notification (or the ?openChat=/
// ?answerCall= link it opened the app with) to the right screen
function handleNotificationRoute(data) {

    if (!data) return;

    if (data.type === "call" && data.fromId) {
        waitForIncomingOfferAndAnswer(data.fromId);
    } else if (data.type === "message" && data.chatId) {
        openChatFromNotification(data.chatId);
    }
}

function openChatFromNotification(chatId) {

    if (isGroupChatId(chatId)) {
        const group = myGroups.get(chatId);
        if (group) openChat(group.id, group.name, group);
        return;
    }

    const name =
        (usersOnline[chatId] && usersOnline[chatId].name) ||
        (friendProfiles[chatId] && friendProfiles[chatId].name) ||
        chatId;
    openChat(chatId, name);
}

// the actual WebRTC offer only arrives over the socket (see
// socket.on("incoming-call") below) - it may take a moment to land
// after we've just (re)joined, so this waits briefly rather than
// assuming it's already there the instant the app opens
function waitForIncomingOfferAndAnswer(fromId, triesLeft = 25) {

    if (pendingOffer && pendingOffer.fromId === fromId) {
        if (acceptCallBtn) acceptCallBtn.click();
        return;
    }

    if (triesLeft <= 0) return;

    setTimeout(() => waitForIncomingOfferAndAnswer(fromId, triesLeft - 1), 200);
}

if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (event) => {
        if (event.data && event.data.type === "notification-click") {
            handleNotificationRoute(event.data.data);
        }
    });
}

let me = null;
let activeChat = null;
let myAvatar =
    localStorage.getItem("siteChatAvatar") || null;

// groups the current user belongs to, id -> group object
// { id, name, memberIds, adminIds, createdBy }
const myGroups = new Map();

// group ids always start with "g_" (assigned by the server) so
// this never needs a lookup - see convoKey/renderMessages/etc.
function isGroupChatId(id) {
    return typeof id === "string" && id.startsWith("g_");
}

const conversations = {};
const usersOnline = {};
const unreadCounts = {};

// conversation ids whose history has already been fetched from the
// server this session, so re-opening a chat doesn't re-fetch it
const historyLoaded = new Set();

// per-conversation disappearing-messages setting, keyed by the other
// user's id: { enabled, seconds }
const disappearingSettings = {};

// per-conversation "where you reached": the id of the last message
// each side has read, keyed by the other user's id
const lastReadPointers = {};

const DISAPPEARING_OPTIONS = [
    { seconds: 0, label: "Off" },
    { seconds: 86400, label: "24 hours" },
    { seconds: 604800, label: "7 days" },
    { seconds: 7776000, label: "90 days" }
];

// message being replied to right now (or null)
let replyingTo = null;
let editingMessage = null;
const EDIT_MESSAGE_WINDOW_MS = 15 * 60 * 1000;
let currentAccountView = null;
let myPrivacySettings = { lastSeen: "everyone", online: "same", readReceipts: true };
let myBlockedContactIds = [];

const savedName =
    localStorage.getItem("siteChatName");

const savedPhone =
    localStorage.getItem("siteChatPhone");

// the phone number shown in Settings > Account - starts as whatever
// was saved at sign-in, updated in place after a successful "Change
// number" so a page refresh isn't needed to see the new one
let myAccountPhone = savedPhone;

// one pinned message id per conversation: { [convoKey]: messageId }
const pinnedMessages = {};

const friendIds = new Set(
    JSON.parse(
        localStorage.getItem("siteChatFriends") || "[]"
    )
);

// Cache of { id: { name, avatar } } for every friend we've ever seen
// online, so the friends panel can still show their name/avatar
// (just without the green dot) after they go offline, instead of
// dropping them from the list entirely.
const friendProfiles =
    JSON.parse(
        localStorage.getItem("siteChatFriendProfiles") || "{}"
    );

function saveFriendProfiles() {

    localStorage.setItem(
        "siteChatFriendProfiles",
        JSON.stringify(friendProfiles)
    );

}

function cacheFriendProfile(u) {

    if (!u || !u.id) return;

    friendProfiles[u.id] = {
        name: u.name,
        avatar: u.avatar || null,
        phone: u.phone || (friendProfiles[u.id] && friendProfiles[u.id].phone) || null
    };

    saveFriendProfiles();

}

// ------------------------------------------------------------
// Phone numbers, chat-list previews and new-message alerts
// ------------------------------------------------------------

// last message of each chat as the server reports it, so the list can
// show it before that chat has been opened: { [chatId]: {...} }
const chatPreviews = {};

const baseDocumentTitle = document.title;

// 0722123456 -> "0722 123 456", 254722123456 -> "+254 722 123 456"
function formatPhoneDisplay(raw) {

    const digits = String(raw || "").replace(/\D/g, "");

    if (!digits) return "";

    if (digits.length === 10 && digits[0] === "0") {
        return `${digits.slice(0, 4)} ${digits.slice(4, 7)} ${digits.slice(7)}`;
    }

    if (digits.length === 12 && digits.startsWith("254")) {
        return `+254 ${digits.slice(3, 6)} ${digits.slice(6, 9)} ${digits.slice(9)}`;
    }

    return String(raw);
}

function getPersonPhone(id) {

    const live = usersOnline[id];
    if (live && live.phone) return live.phone;

    const cached = friendProfiles[id];
    return (cached && cached.phone) || "";
}

// shows the person's number next to their name in the open chat's header
function syncChatHeaderPhone() {

    if (typeof chatWith === "undefined" || !chatWith) return;

    const phone =
        activeChat && !activeChat.isGroup
            ? formatPhoneDisplay(getPersonPhone(activeChat.id))
            : "";

    if (phone) chatWith.dataset.phone = phone;
    else delete chatWith.dataset.phone;
}

function updateDocumentTitleBadge() {

    const total =
        Object.values(unreadCounts).reduce((sum, n) => sum + (n || 0), 0);

    document.title = total ? `(${total}) ${baseDocumentTitle}` : baseDocumentTitle;
}

// WhatsApp-style time: today -> 14:05, yesterday -> "Yesterday",
// this week -> weekday, older -> 03/09/2026
function formatChatListTime(ts) {

    if (!ts) return "";

    const d = new Date(ts);
    const now = new Date();

    const dayStart = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
    const days = Math.round((dayStart(now) - dayStart(d)) / 86400000);

    if (days <= 0) return formatTime(ts);
    if (days === 1) return "Yesterday";
    if (days < 7) return d.toLocaleDateString([], { weekday: "long" });

    return d.toLocaleDateString([], { day: "2-digit", month: "2-digit", year: "numeric" });
}

function previewTextFromServer(p) {

    if (p.deletedForEveryone) return "This message was deleted";
    if (p.text) return p.text;

    return messagePreviewText({
        attachment: p.attachmentKind
            ? { kind: p.attachmentKind, name: p.attachmentName }
            : null
    });
}

// the newest message of a chat: from the loaded conversation if we
// have it, otherwise from what the server told us at sign-in
function getChatPreview(id) {

    const convo = conversations[id];
    const last = convo && convo.length ? convo[convo.length - 1] : null;

    if (last) {
        return {
            text: messagePreviewText(last),
            at: last.at,
            fromId: last.from && last.from.id,
            fromName: last.from && last.from.name
        };
    }

    const p = chatPreviews[id];

    if (!p) return null;

    return {
        text: previewTextFromServer(p),
        at: p.at,
        fromId: p.fromId,
        fromName: p.fromName
    };
}

function chatListPreviewText(id, isGroup) {

    const p = getChatPreview(id);

    if (!p || !p.text) return null;

    if (me && p.fromId === me.id) return `You: ${p.text}`;
    if (isGroup && p.fromName) return `${p.fromName}: ${p.text}`;

    return p.text;
}

function chatLastActivityAt(id) {
    const p = getChatPreview(id);
    return (p && p.at) || 0;
}

let previewRequestTimer = null;

function requestChatPreviews() {

    clearTimeout(previewRequestTimer);

    previewRequestTimer = setTimeout(() => {

        if (!me) return;

        const ids = [...friendIds, ...Array.from(myGroups.keys())];

        if (ids.length) socket.emit("get-chat-previews", { ids });

        // numbers for friends we don't have one for yet (e.g. offline)
        const needPhone = [...friendIds].filter(id => !getPersonPhone(id));

        if (needPhone.length) socket.emit("get-contact-info", { ids: needPhone });

    }, 150);
}

socket.on("contact-info", ({ contacts } = {}) => {

    if (!contacts) return;

    Object.entries(contacts).forEach(([id, c]) => {

        if (!c || !c.phone) return;

        const existing = friendProfiles[id] || {};
        const live = usersOnline[id];

        friendProfiles[id] = {
            name: existing.name || (live && live.name) || id,
            avatar: existing.avatar || (live && live.avatar) || null,
            phone: c.phone
        };
    });

    saveFriendProfiles();
    renderFriendsList();
    syncChatHeaderPhone();

    // a "View contact" tap that was waiting on the number
    if (pendingViewContactId && contacts[pendingViewContactId]) {
        const id = pendingViewContactId;
        pendingViewContactId = null;
        showContactCard(id);
    }
});

socket.on("chat-previews", ({ previews } = {}) => {

    if (!previews) return;

    Object.entries(previews).forEach(([id, p]) => {

        chatPreviews[id] = p;

        // the server knows what was read on any device, so its unread
        // count wins for 1:1 chats (group unread is only tracked live)
        if (!isGroupChatId(id) && !(activeChat && activeChat.id === id)) {
            if (p.unread) unreadCounts[id] = p.unread;
            else delete unreadCounts[id];
        }
    });

    renderFriendsList();
    renderGroupsList();
});

// ---- new message alerts ----

let messageBannerTimer = null;

function showMessageBanner(convoKey, title, body) {

    let banner = document.getElementById("messageBanner");

    if (!banner) {
        banner = document.createElement("div");
        banner.id = "messageBanner";
        banner.className = "message-banner";
        document.body.appendChild(banner);
    }

    banner.innerHTML = "<strong></strong><span></span>";
    banner.children[0].textContent = title;
    banner.children[1].textContent = body;

    banner.onclick = () => {
        banner.classList.remove("visible");
        openChatFromNotification(convoKey);
    };

    banner.classList.add("visible");

    clearTimeout(messageBannerTimer);
    messageBannerTimer = setTimeout(() => banner.classList.remove("visible"), 4500);
}

// a system notification for when this tab is open but in the
// background (the server only pushes to people with no live socket)
async function showSystemMessageNotification(convoKey, title, body, icon) {

    if (!("Notification" in window) || Notification.permission !== "granted") return;

    const data = {
        type: "message",
        title,
        body,
        chatId: convoKey,
        chatName: title,
        icon: icon || null
    };

    try {

        const reg =
            "serviceWorker" in navigator
                ? await navigator.serviceWorker.getRegistration()
                : null;

        if (reg) {
            await reg.showNotification(title, {
                body,
                icon: icon || undefined,
                tag: `chat-${convoKey}`,
                renotify: true,
                vibrate: [200, 100, 200],
                data
            });
            return;
        }

    } catch (error) { /* fall through to the plain notification */ }

    try {

        const n = new Notification(title, { body, icon: icon || undefined, tag: `chat-${convoKey}` });

        n.onclick = () => {
            window.focus();
            openChatFromNotification(convoKey);
            n.close();
        };

    } catch (error) { /* notifications not available here */ }
}

function notifyIncomingMessage(msg, convoKey) {

    const inView = !document.hidden && document.hasFocus();

    // already looking at that very chat - nothing to announce
    if (inView && activeChat && activeChat.id === convoKey) return;

    const group = isGroupChatId(convoKey) ? myGroups.get(convoKey) : null;
    const senderName = (msg.from && msg.from.name) || "New message";
    const title = group ? group.name : senderName;
    const preview = messagePreviewText(msg) || "New message";
    const body = group ? `${senderName}: ${preview}` : preview;

    if (inView) {
        showMessageBanner(convoKey, title, body);
    } else {
        showSystemMessageNotification(convoKey, title, body, msg.from && msg.from.avatar);
    }
}

// browsers only allow the permission prompt from a tap/click
let notificationPromptArmed = false;

function armNotificationPermissionPrompt() {

    if (notificationPromptArmed) return;
    if (!("Notification" in window) || Notification.permission !== "default") return;

    notificationPromptArmed = true;

    document.addEventListener("click", () => {
        if (Notification.permission === "default") {
            try { Notification.requestPermission(); } catch (error) { /* ignore */ }
        }
    }, { once: true });
}

const pendingSent = new Set(
    JSON.parse(
        localStorage.getItem("siteChatPendingSent") || "[]"
    )
);

const pendingReceived = new Map();


// ============================================================
// DOM
// ============================================================

const joinScreen =
    document.getElementById("joinScreen");

const nameInput =
    document.getElementById("nameInput");

const phoneInput =
    document.getElementById("phoneInput");

const joinBtn =
    document.getElementById("joinBtn");

const joinFormFields =
    document.getElementById("joinFormFields");

const autoSigninState =
    document.getElementById("autoSigninState");

const autoSigninText =
    document.getElementById("autoSigninText");

// Guards the "Welcome back - signing you in..." state below: if the
// server never answers the auto-join with any of "joined",
// "name-taken", "account-required", or "connect_error" (a hung
// request, a dropped connection that doesn't error out, etc.), the
// screen would otherwise sit on that message forever with no way
// out. This forces it back to the normal form after a timeout.
let autoSigninTimeout = null;

// True only while we're mid the automatic "sign back in" attempt that
// fires on page load using a saved name/phone - never during a manual
// tap of the Join button. Used below to decide whether a "no account
// found" rejection is safe to quietly paper over (see
// pendingSilentAutoRecreate).
let isAutoSigninAttempt = false;

// True only while we're silently re-registering this device's own
// account after the server rejected it as "not found" - guards
// against looping and tells the account-created/-exists/-error
// handlers below to finish signing in quietly instead of showing the
// normal "Create new account" UI.
let pendingSilentAutoRecreate = false;
let autoRecreateAttempted = false;

const forgotNameBtn =
    document.getElementById("forgotNameBtn");

const forgotNameModal =
    document.getElementById("forgotNameModal");

const forgotNameBackdrop =
    document.getElementById("forgotNameBackdrop");

const closeForgotModal =
    document.getElementById("closeForgotModal");

const forgotPhoneInput =
    document.getElementById("forgotPhoneInput");

const forgotNameMsg =
    document.getElementById("forgotNameMsg");

const forgotNameSubmit =
    document.getElementById("forgotNameSubmit");

const createAccountBtn =
    document.getElementById("createAccountBtn");

const createAccountModal =
    document.getElementById("createAccountModal");

const createAccountBackdrop =
    document.getElementById("createAccountBackdrop");

const closeCreateAccountModalBtn =
    document.getElementById("closeCreateAccountModal");

const createAccountNameInput =
    document.getElementById("createAccountNameInput");

const createAccountPhoneInput =
    document.getElementById("createAccountPhoneInput");

const createAccountMsg =
    document.getElementById("createAccountMsg");

const createAccountSubmit =
    document.getElementById("createAccountSubmit");

const twoStepPinModal =
    document.getElementById("twoStepPinModal");

const twoStepPinBackdrop =
    document.getElementById("twoStepPinBackdrop");

const closeTwoStepPinModalBtn =
    document.getElementById("closeTwoStepPinModal");

const twoStepPinInput =
    document.getElementById("twoStepPinInput");

const twoStepPinMsg =
    document.getElementById("twoStepPinMsg");

const twoStepPinSubmit =
    document.getElementById("twoStepPinSubmit");

const niceAlertModal =
    document.getElementById("niceAlertModal");

const niceAlertBackdrop =
    document.getElementById("niceAlertBackdrop");

const niceAlertIcon =
    document.getElementById("niceAlertIcon");

const niceAlertTitle =
    document.getElementById("niceAlertTitle");

const niceAlertMsg =
    document.getElementById("niceAlertMsg");

const niceAlertOk =
    document.getElementById("niceAlertOk");

const niceConfirmModal =
    document.getElementById("niceConfirmModal");

const niceConfirmBackdrop =
    document.getElementById("niceConfirmBackdrop");

const niceConfirmIcon =
    document.getElementById("niceConfirmIcon");

const niceConfirmTitle =
    document.getElementById("niceConfirmTitle");

const niceConfirmMsg =
    document.getElementById("niceConfirmMsg");

const niceConfirmCancel =
    document.getElementById("niceConfirmCancel");

const niceConfirmOkBtn =
    document.getElementById("niceConfirmOk");

const app =
    document.getElementById("app");

const meName =
    document.getElementById("meName");

const userListEl =
    document.getElementById("friendsList");

const chatBackBtn =
    document.getElementById("chatBackBtn");

const chatWith =
    document.getElementById("chatWith");

const chatStatus =
    document.getElementById("chatStatus");

const headerActions =
    document.getElementById("headerActions");

const disappearingBtn =
    document.getElementById("disappearingBtn");

const disappearingMenu =
    document.getElementById("disappearingMenu");

const disappearingOptions =
    document.getElementById("disappearingOptions");

const messagesEl =
    document.getElementById("messages");

const composer =
    document.getElementById("composer");

const textInput =
    document.getElementById("textInput");

const sendBtn =
    document.getElementById("sendBtn");

const attachBtn =
    document.getElementById("attachBtn");

const fileInput =
    document.getElementById("fileInput");

const micBtn =
    document.getElementById("micBtn");

const recordingBar =
    document.getElementById("recordingBar");

const recTimer =
    document.getElementById("recTimer");

const cancelRecBtn =
    document.getElementById("cancelRecBtn");

const pauseRecBtn =
    document.getElementById("pauseRecBtn");

const stopRecBtn =
    document.getElementById("stopRecBtn");

const audioCallBtn =
    document.getElementById("audioCallBtn");

const videoCallBtn =
    document.getElementById("videoCallBtn");

const addParticipantBtn =
    document.getElementById("addParticipantBtn");

const newGroupBtn =
    document.getElementById("newGroupBtn");

const groupsListEl =
    document.getElementById("groupsList");

const emojiBtn =
    document.getElementById("emojiBtn");

const emojiPanel =
    document.getElementById("emojiPanel");

const emojiGrid =
    document.getElementById("emojiGrid");

const stickerGrid =
    document.getElementById("stickerGrid");

const emojiTabContent =
    document.getElementById("emojiTabContent");

const stickerTabContent =
    document.getElementById("stickerTabContent");

const emojiSearch =
    document.getElementById("emojiSearch");

const emojiCategoryBar =
    document.getElementById("emojiCategoryBar");

const stickerCategoryBar =
    document.getElementById("stickerCategoryBar");

const gifTabContent =
    document.getElementById("gifTabContent");

const gifSearch =
    document.getElementById("gifSearch");

const gifGrid =
    document.getElementById("gifGrid");

const replyPreviewBar =
    document.getElementById("replyPreviewBar");

const replyPreviewName =
    document.getElementById("replyPreviewName");

const replyPreviewText =
    document.getElementById("replyPreviewText");

const replyPreviewClose =
    document.getElementById("replyPreviewClose");

const pinnedBanner =
    document.getElementById("pinnedBanner");

const pinnedBannerText =
    document.getElementById("pinnedBannerText");

const pinnedBannerClose =
    document.getElementById("pinnedBannerClose");


// ============================================================
// ACCOUNT
// ============================================================

const accountBtn =
    document.getElementById("accountBtn");

const accountMenu =
    document.getElementById("accountMenu");

const accountName =
    document.getElementById("accountName");

const accountAvatar =
    document.getElementById("accountAvatar");

const accountAvatarInner =
    document.getElementById("accountAvatarInner");

const avatarInput =
    document.getElementById("avatarInput");

const avatarEditBadge =
    document.getElementById("avatarEditBadge");

const friendsCount =
    document.getElementById("friendsCount");

const requestsCount =
    document.getElementById("requestsCount");

const accountRequestDot =
    document.getElementById("accountRequestDot");

const logoutBtn =
    document.getElementById("logoutBtn");

const deleteAccountBtn =
    document.getElementById("deleteAccountBtn");

const accountPanel =
    document.getElementById("accountPanel");

const accountPanelTitle =
    document.getElementById("accountPanelTitle");

const accountPanelSubtitle =
    document.getElementById("accountPanelSubtitle");

const accountPanelBody =
    document.getElementById("accountPanelBody");

const closeAccountPanel =
    document.getElementById("closeAccountPanel");


// ============================================================
// FIND FRIEND
// ============================================================

const findFriendBtn =
    document.getElementById("findFriendBtn");

const findFriendPanel =
    document.getElementById("findFriendPanel");

const closeFindFriend =
    document.getElementById("closeFindFriend");

const friendSearchInput =
    document.getElementById("friendSearchInput");

const allUsersList =
    document.getElementById("allUsersList");

const findFriendOverlay =
    document.querySelector(".find-friend-overlay");

const findFriendCard =
    document.querySelector(".find-friend-card");


// ============================================================
// COUNTS
// ============================================================

const onlineFriendsCount =
    document.getElementById(
        "onlineFriendsCount"
    );


// ============================================================
// CALL DOM
// ============================================================

const callOverlay =
    document.getElementById("callOverlay");

const callStatusText =
    document.getElementById(
        "callStatusText"
    );

const remoteVideo =
    document.getElementById("remoteVideo");

const localVideo =
    document.getElementById("localVideo");

const muteBtn =
    document.getElementById("muteBtn");

const speakerBtn =
    document.getElementById("speakerBtn");

const screenShareBtn =
    document.getElementById("screenShareBtn");

const recordCallBtn =
    document.getElementById("recordCallBtn");

const callRecordingBadge =
    document.getElementById("callRecordingBadge");

const hangupBtn =
    document.getElementById("hangupBtn");

const minimizeCallBtn =
    document.getElementById("minimizeCallBtn");

const callTimerText =
    document.getElementById("callTimerText");

const floatingCallBubble =
    document.getElementById("floatingCallBubble");

const floatingCallBubbleLabel =
    document.getElementById("floatingCallBubbleLabel");

const floatingCallBubbleIcon =
    document.getElementById("floatingCallBubbleIcon");

const floatingCallBubbleTimer =
    document.getElementById("floatingCallBubbleTimer");

const floatingCallBubbleHangup =
    document.getElementById("floatingCallBubbleHangup");

const activeCallBanner =
    document.getElementById("activeCallBanner");

const activeCallBannerText =
    document.getElementById("activeCallBannerText");

const activeCallBannerJoin =
    document.getElementById("activeCallBannerJoin");

const incomingCall =
    document.getElementById("incomingCall");

const incomingText =
    document.getElementById("incomingText");

const acceptCallBtn =
    document.getElementById(
        "acceptCallBtn"
    );

const declineCallBtn =
    document.getElementById(
        "declineCallBtn"
    );


// ============================================================
// SOUND KIT — notification & ringtone playback
// (tones are synthesized with the Web Audio API, so there are no
// external sound files to load/license — plus a "from device" option
// per section that plays back a user-uploaded clip instead)
// ============================================================

let audioCtx = null;

function getAudioCtx() {

    if (!audioCtx) {

        const AC =
            window.AudioContext ||
            window.webkitAudioContext;

        if (!AC) return null;

        audioCtx = new AC();

    }


    if (audioCtx.state === "suspended") {

        audioCtx.resume();

    }


    return audioCtx;

}


function playTone(
    ctx,
    { freq, start, duration, type = "sine", gain = 0.22 }
) {

    if (!ctx) return;

    const osc =
        ctx.createOscillator();

    const g =
        ctx.createGain();

    osc.type = type;

    osc.frequency.setValueAtTime(
        freq,
        ctx.currentTime + start
    );

    g.gain.setValueAtTime(
        0,
        ctx.currentTime + start
    );

    g.gain.linearRampToValueAtTime(
        gain,
        ctx.currentTime + start + 0.02
    );

    g.gain.exponentialRampToValueAtTime(
        0.001,
        ctx.currentTime + start + duration
    );

    osc.connect(g);
    g.connect(ctx.destination);

    osc.start(ctx.currentTime + start);
    osc.stop(ctx.currentTime + start + duration + 0.05);

}


const NOTIFICATION_PRESETS = {

    device: {
        label: "Phone default (system sound)",
        play: () => playPhoneMessageSound()
    },

    chime: {
        label: "Chime",
        play: (ctx) => {
            playTone(ctx, { freq: 660, start: 0, duration: 0.18 });
            playTone(ctx, { freq: 880, start: 0.15, duration: 0.25 });
        }
    },

    ping: {
        label: "Ping",
        play: (ctx) => {
            playTone(ctx, { freq: 1000, start: 0, duration: 0.12, type: "triangle", gain: 0.28 });
        }
    },

    bell: {
        label: "Bell",
        play: (ctx) => {
            playTone(ctx, { freq: 523, start: 0, duration: 0.6, gain: 0.2 });
            playTone(ctx, { freq: 1046, start: 0, duration: 0.4, gain: 0.08 });
        }
    },

    marimba: {
        label: "Marimba",
        play: (ctx) => {
            [523, 659, 784].forEach(
                (f, i) =>
                    playTone(ctx, { freq: f, start: i * 0.12, duration: 0.2, type: "triangle" })
            );
        }
    },

    digital: {
        label: "Digital",
        play: (ctx) => {
            playTone(ctx, { freq: 440, start: 0, duration: 0.08, type: "square", gain: 0.16 });
            playTone(ctx, { freq: 440, start: 0.12, duration: 0.08, type: "square", gain: 0.16 });
        }
    }

};


// plays a repeating back-and-forth tone for `totalLen` seconds — this
// is what makes a ringtone sound like a sustained "brrring" instead
// of a single short blip
function playTrill(
    ctx,
    { freqs, toneLen = 0.14, totalLen = 2, type = "sine", gain = 0.22 }
) {

    let t = 0;
    let i = 0;

    while (t < totalLen) {

        playTone(
            ctx,
            {
                freq: freqs[i % freqs.length],
                start: t,
                duration: toneLen,
                type,
                gain
            }
        );

        t += toneLen;
        i++;

    }

}


const RINGTONE_PRESETS = {

    device: {
        label: "Phone default (system ringtone)",
        cycleMs: 3500,
        play: () => previewPhoneRing()
    },

    whatsapp: {
        label: "WhatsApp-style Ring",
        cycleMs: 3200,
        // a bright two-note "brring-brring" double pulse, repeated -
        // close in cadence/feel to the familiar WhatsApp ringtone
        // without reproducing any actual copyrighted audio
        play: (ctx) => {
            [0, 0.32].forEach(offset => {
                playTone(ctx, { freq: 1000, start: offset, duration: 0.22, type: "sine", gain: 0.26 });
                playTone(ctx, { freq: 1300, start: offset + 0.06, duration: 0.2, type: "sine", gain: 0.2 });
            });
        }
    },

    classic: {
        label: "Classic Ring",
        cycleMs: 3600,
        play: (ctx) =>
            playTrill(ctx, {
                freqs: [480, 620],
                toneLen: 0.16,
                totalLen: 2.2,
                gain: 0.22
            })
    },

    marimbaRing: {
        label: "Marimba Ring",
        cycleMs: 3800,
        play: (ctx) =>
            playTrill(ctx, {
                freqs: [523, 659, 784, 659],
                toneLen: 0.18,
                totalLen: 2.4,
                type: "triangle",
                gain: 0.22
            })
    },

    pulse: {
        label: "Pulse",
        cycleMs: 3400,
        play: (ctx) =>
            playTrill(ctx, {
                freqs: [700, 700, 900],
                toneLen: 0.16,
                totalLen: 2,
                type: "square",
                gain: 0.16
            })
    },

    soft: {
        label: "Soft Bell",
        cycleMs: 3800,
        play: (ctx) => {

            playTone(ctx, { freq: 587, start: 0, duration: 0.9, gain: 0.18 });
            playTone(ctx, { freq: 784, start: 0.05, duration: 0.8, gain: 0.1 });
            playTone(ctx, { freq: 587, start: 1.1, duration: 0.9, gain: 0.18 });
            playTone(ctx, { freq: 784, start: 1.15, duration: 0.8, gain: 0.1 });

        }
    }

};


function getSoundChoice(kind) {

    return (
        localStorage.getItem(`siteChat${kind}Choice`) ||
        "device"
    );

}


function getSoundPresets(kind) {

    return kind === "Ringtone" ?
        RINGTONE_PRESETS :
        NOTIFICATION_PRESETS;

}


function playNotificationSound() {

    const choice =
        getSoundChoice("Notification");

    if (choice === "custom") {

        const dataUrl =
            localStorage.getItem(
                "siteChatNotificationCustom"
            );

        if (dataUrl) {

            const audio =
                new Audio(dataUrl);

            audio.play().catch(
                () => {}
            );

        }

        return;

    }


    const preset =
        NOTIFICATION_PRESETS[choice];

    if (preset) {

        preset.play(
            getAudioCtx()
        );

    }

}


let ringtoneInterval =
    null;

let ringtoneAudioEl =
    null;

function startRingtoneLoop(isIncoming) {

    stopRingtoneLoop();

    const choice =
        getSoundChoice("Ringtone");

    // "Phone default": the phone itself rings/vibrates for an
    // incoming call. Outgoing ringback (or no notification
    // permission) falls back to the built-in ring below.
    if (choice === "device" && isIncoming && phoneSoundsAvailable()) {
        startPhoneRing();
        return;
    }

    if (choice === "custom") {

        const dataUrl =
            localStorage.getItem(
                "siteChatRingtoneCustom"
            );

        if (dataUrl) {

            ringtoneAudioEl =
                new Audio(dataUrl);

            ringtoneAudioEl.loop =
                true;

            ringtoneAudioEl.play().catch(
                () => {}
            );

        }

        return;

    }


    const preset =
        (choice !== "device" && RINGTONE_PRESETS[choice]) ||
        RINGTONE_PRESETS.whatsapp;

    const ctx =
        getAudioCtx();

    preset.play(ctx);

    ringtoneInterval =
        setInterval(
            () => preset.play(ctx),
            preset.cycleMs
        );

}

function stopRingtoneLoop() {

    stopPhoneRing();

    if (ringtoneInterval) {

        clearInterval(
            ringtoneInterval
        );

        ringtoneInterval =
            null;

    }


    if (ringtoneAudioEl) {

        ringtoneAudioEl.pause();

        ringtoneAudioEl =
            null;

    }

}


// max size for a custom uploaded sound, kept small since it's
// stored as a base64 string in localStorage (which typically caps
// out around 5-10MB total per site)
const MAX_CUSTOM_SOUND_BYTES =
    1.5 * 1024 * 1024;

function handleCustomSoundUpload(
    kind,
    file
) {

    return new Promise(
        (resolve, reject) => {

            if (!file.type.startsWith("audio/")) {

                reject(
                    new Error(
                        "Please choose an audio file."
                    )
                );

                return;

            }


            if (file.size > MAX_CUSTOM_SOUND_BYTES) {

                reject(
                    new Error(
                        "That file is too large — please choose something under 1.5MB (a short clip is plenty)."
                    )
                );

                return;

            }


            const reader =
                new FileReader();

            reader.onload =
                () => {

                    localStorage.setItem(
                        `siteChat${kind}Custom`,
                        reader.result
                    );

                    localStorage.setItem(
                        `siteChat${kind}Choice`,
                        "custom"
                    );

                    resolve();

                };

            reader.onerror =
                () =>
                    reject(
                        new Error(
                            "Couldn't read that file."
                        )
                    );

            reader.readAsDataURL(
                file
            );

        }
    );

}

if (joinBtn) {

    joinBtn.addEventListener(
        "click",
        () => {
            isAutoSigninAttempt = false;
            join();
        }
    );

}


if (nameInput) {

    nameInput.addEventListener(
        "keydown",
        (e) => {

            if (e.key === "Enter") {
                isAutoSigninAttempt = false;
                join();
            }

        }
    );

}


if (phoneInput) {

    phoneInput.addEventListener(
        "keydown",
        (e) => {

            if (e.key === "Enter") {
                isAutoSigninAttempt = false;
                join();
            }

        }
    );

}


// Only Safaricom and Airtel Kenya mobile numbers are accepted. This
// mirrors the server-side check in server.js - type="tel" on the
// inputs doesn't validate anything on its own, so we check it
// ourselves. Accepts 07XX/01XX local format or +254/254 country-code
// format, with spaces/dashes stripped.
//
// Declared here, above the auto sign-in block below, on purpose:
// a returning user's join() call fires immediately on page load and
// reaches isValidKenyanMobile() synchronously, so these lists must
// already be initialized by then. They used to sit further down the
// file - past the point that first call happens - which threw
// "Cannot access 'SAFARICOM_PREFIXES' before initialization" and
// aborted the rest of this script (every socket.on handler included)
// before it ever ran, leaving returning users stuck on the
// "signing you in…" screen forever.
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


// ---- returning user: auto sign back in until they log out ----

if (
    savedName &&
    savedPhone &&
    nameInput
) {

    nameInput.value =
        savedName;

    if (phoneInput) {
        phoneInput.value = savedPhone;
    }

    // show a lightweight "signing you in…" state instead of the
    // full form, so a returning user lands straight in the app
    // rather than seeing empty inputs flash by
    if (joinFormFields) joinFormFields.classList.add("hidden");

    if (autoSigninState) {
        autoSigninState.classList.remove("hidden");
        if (autoSigninText) {
            autoSigninText.textContent = `Welcome back, ${savedName} — signing you in…`;
        }
    }

    isAutoSigninAttempt = true;
    join();

    autoSigninTimeout = setTimeout(() => {

        autoSigninTimeout = null;
        resetJoinButton();

        showNiceAlert(
            "That's taking longer than expected. Please check your connection and tap Join again.",
            { title: "Couldn't sign you in", icon: "fa-triangle-exclamation" }
        );

    }, 12000);

} else if (savedName && nameInput) {

    // we know their name but not their phone number (e.g. saved
    // before accounts existed) - pre-fill it but let them fill in
    // their phone number and tap Join themselves rather than
    // auto-submitting
    nameInput.value = savedName;

}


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

    return /^\d{9}$/.test(digits) ? digits : null;
}

function isValidKenyanMobile(value) {

    const digits = toNationalDigits(value);

    if (!digits) return false;

    const prefix = digits.slice(0, 3);

    return SAFARICOM_PREFIXES.includes(prefix) || AIRTEL_PREFIXES.includes(prefix);
}

function join() {

    if (!nameInput) return;

    const name =
        nameInput.value.trim();

    if (!name) return;

    const phone =
        phoneInput ? phoneInput.value.trim() : "";

    if (!phone) {

        resetJoinButton();

        showNiceAlert(
            "Enter the phone number you used to create your account, then join. Don't have one yet? Tap \"Create new account\" first.",
            { title: "Phone number needed", icon: "fa-user-lock", onClose: () => {
                if (phoneInput) phoneInput.focus();
            } }
        );

        return;
    }

    if (!isValidKenyanMobile(phone)) {

        resetJoinButton();

        showNiceAlert(
            "Enter a valid Safaricom or Airtel Kenya number (e.g. 0722 123 456).",
            { title: "Check your phone number", icon: "fa-triangle-exclamation", onClose: () => {
                if (phoneInput) phoneInput.focus();
            } }
        );

        return;
    }

    // audio playback needs a user gesture to unlock in most browsers —
    // the join click is that gesture, so future notification/ringtone
    // sounds triggered by socket events don't need one of their own
    getAudioCtx();

    localStorage.setItem(
        "siteChatName",
        name
    );

    localStorage.setItem("siteChatPhone", phone);

    if (joinBtn) {

        joinBtn.disabled =
            true;

        joinBtn.dataset.originalText =
            joinBtn.dataset.originalText ||
            joinBtn.textContent;

        joinBtn.textContent =
            "Joining...";

    }

    socket.emit(
        "join",
        { name, phone }
    );

}


function resetJoinButton() {

    // back out of the "signing you in…" auto-login state, if we
    // were in it, and show the real form again
    if (autoSigninTimeout) {
        clearTimeout(autoSigninTimeout);
        autoSigninTimeout = null;
    }

    if (joinFormFields) joinFormFields.classList.remove("hidden");
    if (autoSigninState) autoSigninState.classList.add("hidden");

    if (!joinBtn) return;

    joinBtn.disabled =
        false;

    joinBtn.textContent =
        joinBtn.dataset.originalText ||
        "Join";

}


socket.on(
    "connect_error",
    () => {

        resetJoinButton();

    }
);


// ============================================================
// DECORATED ALERT (replaces native alert() for user-facing messages)
// ============================================================

function showNiceAlert(message, { title = "Heads up", icon = "fa-triangle-exclamation", onClose } = {}) {

    if (!niceAlertModal) {
        alert(message);
        if (onClose) onClose();
        return;
    }

    if (niceAlertTitle) niceAlertTitle.textContent = title;
    if (niceAlertMsg) niceAlertMsg.textContent = message;
    if (niceAlertIcon) niceAlertIcon.innerHTML = `<i class="fa-solid ${icon}"></i>`;

    niceAlertModal.classList.remove("hidden");

    const close = () => {
        niceAlertModal.classList.add("hidden");
        niceAlertOk.removeEventListener("click", close);
        niceAlertBackdrop.removeEventListener("click", close);
        if (onClose) onClose();
    };

    niceAlertOk.addEventListener("click", close);
    niceAlertBackdrop.addEventListener("click", close);
}


// ============================================================
// DECORATED CONFIRM (replaces native confirm() for user prompts)
// Returns a Promise<boolean> — use with async/await or .then()
// ============================================================

function showNiceConfirm(message, { title = "Are you sure?", icon = "fa-triangle-exclamation", danger = true, confirmText = "Confirm", cancelText = "Cancel" } = {}) {

    return new Promise((resolve) => {

        if (!niceConfirmModal) {
            resolve(window.confirm(message));
            return;
        }

        if (niceConfirmTitle) niceConfirmTitle.textContent = title;
        if (niceConfirmMsg) niceConfirmMsg.textContent = message;
        if (niceConfirmIcon) {
            niceConfirmIcon.innerHTML = `<i class="fa-solid ${icon}"></i>`;
            niceConfirmIcon.classList.toggle("info", !danger);
        }
        if (niceConfirmOkBtn) {
            niceConfirmOkBtn.textContent = confirmText;
            niceConfirmOkBtn.classList.toggle("danger", danger);
        }
        if (niceConfirmCancel) niceConfirmCancel.textContent = cancelText;

        niceConfirmModal.classList.remove("hidden");

        const finish = (result) => {
            niceConfirmModal.classList.add("hidden");
            niceConfirmOkBtn.removeEventListener("click", onOk);
            niceConfirmCancel.removeEventListener("click", onCancel);
            niceConfirmBackdrop.removeEventListener("click", onCancel);
            resolve(result);
        };

        const onOk = () => finish(true);
        const onCancel = () => finish(false);

        niceConfirmOkBtn.addEventListener("click", onOk);
        niceConfirmCancel.addEventListener("click", onCancel);
        niceConfirmBackdrop.addEventListener("click", onCancel);
    });
}


// ============================================================
// NAME ALREADY TAKEN
// ============================================================

socket.on(
    "name-taken",
    ({ name }) => {

        resetJoinButton();

        localStorage.removeItem(
            "siteChatName"
        );

        if (joinScreen) {

            joinScreen.classList.remove(
                "hidden"
            );

        }

        if (app) {

            app.classList.add(
                "hidden"
            );

        }

        showNiceAlert(
            `"${name}" is already online right now. Please choose a different name.`,
            { title: "Name already taken", icon: "fa-user-group", onClose: () => {

                if (nameInput) {

                    nameInput.value =
                        "";

                    nameInput.focus();

                }

            } }
        );

    }
);


// ============================================================
// ACCOUNT REQUIRED (join was rejected - no matching account)
// ============================================================

socket.on(
    "account-required",
    ({ reason, phone, name } = {}) => {

        resetJoinButton();

        const savedNameNow = localStorage.getItem("siteChatName") || "";
        const savedPhoneNow = localStorage.getItem("siteChatPhone") || "";

        // The server's own record of this account can be reset without
        // anything the user did - e.g. a free hosting tier that wipes
        // its disk whenever the server cold-starts after idling. If
        // this device still remembers the exact name/phone it signed
        // in with last time, and this was the automatic "sign back in"
        // attempt (not someone manually typing into the Join form),
        // quietly re-register that same account instead of sending a
        // returning user back to "create an account" for one they
        // already made.
        if (
            reason === "not-found" &&
            isAutoSigninAttempt &&
            !autoRecreateAttempted &&
            savedNameNow &&
            savedPhoneNow
        ) {

            autoRecreateAttempted = true;
            pendingSilentAutoRecreate = true;

            socket.emit("create-account", { name: savedNameNow, phone: savedPhoneNow });
            return;

        }

        localStorage.removeItem("siteChatName");
        localStorage.removeItem("siteChatPhone");

        if (joinScreen) joinScreen.classList.remove("hidden");
        if (app) app.classList.add("hidden");

        let message;

        if (reason === "not-found") {
            message = `We don't have an account for ${phone || "that phone number"} yet. Tap "Create new account" first.`;
        } else if (reason === "mismatch") {
            message = `That name doesn't match the account for ${phone || "that phone number"}${name ? ` (it's registered as "${name}")` : ""}. Try "Forgot your name?" or check your phone number.`;
        } else if (reason === "invalid-phone") {
            message = "Enter a valid Safaricom or Airtel Kenya number. Please check it and try again.";
        } else {
            message = "Enter the phone number you used to create your account, then join.";
        }

        showNiceAlert(
            message,
            { title: "Account needed", icon: "fa-user-lock", onClose: () => {

                if (reason === "mismatch" && name && nameInput) {
                    nameInput.value = name;
                }

                if (phoneInput) phoneInput.focus();
                else if (nameInput) nameInput.focus();

            } }
        );

    }
);


// ============================================================
// TWO-STEP VERIFICATION (PIN prompt shown at login)
// ============================================================

// which phone number the pending "join-verify-pin" submission is
// for - set when the server tells us this account has a PIN, and
// cleared once the modal closes (by success or by cancelling)
let pendingTwoStepPhone = null;

socket.on(
    "two-step-pin-required",
    ({ phone } = {}) => {

        resetJoinButton();

        pendingTwoStepPhone =
            phone || (phoneInput ? phoneInput.value.trim() : "");

        openTwoStepPinModal();
    }
);

socket.on(
    "two-step-pin-incorrect",
    () => {

        if (twoStepPinSubmit) {
            twoStepPinSubmit.disabled = false;
            twoStepPinSubmit.textContent = "Verify";
        }

        if (twoStepPinMsg) {
            twoStepPinMsg.textContent = "That PIN isn't right. Try again.";
            twoStepPinMsg.classList.remove("hidden");
        }

        if (twoStepPinInput) {
            twoStepPinInput.value = "";
            twoStepPinInput.focus();
        }
    }
);

function openTwoStepPinModal() {

    if (!twoStepPinModal) return;

    if (twoStepPinInput) twoStepPinInput.value = "";

    if (twoStepPinMsg) {
        twoStepPinMsg.classList.add("hidden");
        twoStepPinMsg.textContent = "";
    }

    if (twoStepPinSubmit) {
        twoStepPinSubmit.disabled = false;
        twoStepPinSubmit.textContent = "Verify";
    }

    twoStepPinModal.classList.remove("hidden");

    if (twoStepPinInput) twoStepPinInput.focus();
}

function closeTwoStepPinModal() {

    if (!twoStepPinModal) return;

    twoStepPinModal.classList.add("hidden");
    pendingTwoStepPhone = null;
}

function submitTwoStepPin() {

    if (!twoStepPinInput || !pendingTwoStepPhone) return;

    const pin = twoStepPinInput.value.trim();

    if (!/^\d{6}$/.test(pin)) {

        if (twoStepPinMsg) {
            twoStepPinMsg.textContent = "Enter all 6 digits of your PIN.";
            twoStepPinMsg.classList.remove("hidden");
        }

        return;
    }

    if (twoStepPinMsg) {
        twoStepPinMsg.classList.add("hidden");
        twoStepPinMsg.textContent = "";
    }

    if (twoStepPinSubmit) {
        twoStepPinSubmit.disabled = true;
        twoStepPinSubmit.textContent = "Verifying…";
    }

    socket.emit("join-verify-pin", { phone: pendingTwoStepPhone, pin });
}

if (twoStepPinSubmit) {
    twoStepPinSubmit.addEventListener("click", submitTwoStepPin);
}

if (twoStepPinInput) {

    twoStepPinInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") submitTwoStepPin();
    });

    // numeric-only, capped at 6 digits, as the person types
    twoStepPinInput.addEventListener("input", () => {
        twoStepPinInput.value =
            twoStepPinInput.value.replace(/\D/g, "").slice(0, 6);
    });
}

if (closeTwoStepPinModalBtn) {
    closeTwoStepPinModalBtn.addEventListener("click", () => {
        closeTwoStepPinModal();
        resetJoinButton();
    });
}

if (twoStepPinBackdrop) {
    twoStepPinBackdrop.addEventListener("click", () => {
        closeTwoStepPinModal();
        resetJoinButton();
    });
}


// ============================================================
// FINGERPRINT LOCK (asked for at login when the account has it on)
//
// Uses the device's own fingerprint sensor through WebAuthn. The
// server sends a one-time challenge, the device signs it after a
// successful fingerprint check, and the server verifies that
// signature (see "join-verify-fingerprint" in server.js). The
// fingerprint itself never leaves the device.
// ============================================================

const fingerprintModal =
    document.getElementById("fingerprintModal");

const fingerprintBackdrop =
    document.getElementById("fingerprintBackdrop");

const closeFingerprintModalBtn =
    document.getElementById("closeFingerprintModal");

const fingerprintMsg =
    document.getElementById("fingerprintMsg");

const fingerprintSubmit =
    document.getElementById("fingerprintSubmit");

// { phone, challenge, rpId, credentialIds } for the sign-in that's
// waiting on a fingerprint; cleared once the modal closes
let pendingFingerprint = null;

function fpBufToB64url(buf) {

    const bytes = new Uint8Array(buf);
    let binary = "";

    for (let i = 0; i < bytes.length; i++) {
        binary += String.fromCharCode(bytes[i]);
    }

    return btoa(binary)
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
}

function fpB64urlToBuf(str) {

    const padded =
        String(str) + "=".repeat((4 - (String(str).length % 4)) % 4);

    const binary =
        atob(padded.replace(/-/g, "+").replace(/_/g, "/"));

    const bytes = new Uint8Array(binary.length);

    for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
    }

    return bytes.buffer;
}

function fingerprintErrorMessage(err) {

    const name = err && err.name;

    if (name === "NotAllowedError") {
        return "The fingerprint check was cancelled or timed out. Try again.";
    }

    if (name === "InvalidStateError") {
        return "This device already has a fingerprint set up.";
    }

    if (name === "NotSupportedError") {
        return "This device or browser doesn't support fingerprint sign-in.";
    }

    if (name === "SecurityError") {
        return "Fingerprint sign-in needs a secure (https) connection.";
    }

    return "Something went wrong with the fingerprint check. Try again.";
}

function showFingerprintMsg(text) {

    if (!fingerprintMsg) return;

    fingerprintMsg.textContent = text;
    fingerprintMsg.classList.remove("hidden");
}

function resetFingerprintSubmit() {

    if (!fingerprintSubmit) return;

    fingerprintSubmit.disabled = false;
    fingerprintSubmit.textContent = "Use fingerprint";
}

function openFingerprintModal() {

    if (!fingerprintModal) return;

    if (fingerprintMsg) {
        fingerprintMsg.classList.add("hidden");
        fingerprintMsg.textContent = "";
    }

    resetFingerprintSubmit();

    fingerprintModal.classList.remove("hidden");
}

function closeFingerprintModal() {

    if (!fingerprintModal) return;

    fingerprintModal.classList.add("hidden");
    pendingFingerprint = null;
}

// isAuto = the prompt we open by ourselves the moment the modal
// appears. Some browsers (Safari) only allow the sensor prompt from
// a tap, so a refusal there stays quiet and the button is still
// right there to tap.
async function runFingerprintLogin(isAuto) {

    if (!pendingFingerprint) return;

    if (!webAuthnAvailable()) {
        showFingerprintMsg(
            "This browser can't do fingerprint sign-in. Try another browser, " +
            "or link this device with a QR code from one that's already signed in."
        );
        return;
    }

    if (fingerprintMsg) {
        fingerprintMsg.classList.add("hidden");
        fingerprintMsg.textContent = "";
    }

    if (fingerprintSubmit) {
        fingerprintSubmit.disabled = true;
        fingerprintSubmit.textContent = "Waiting for fingerprint…";
    }

    const request = pendingFingerprint;

    try {

        const credential =
            await navigator.credentials.get({
                publicKey: {
                    challenge: fpB64urlToBuf(request.challenge),
                    rpId: request.rpId,
                    allowCredentials:
                        (request.credentialIds || []).map(id => ({
                            type: "public-key",
                            id: fpB64urlToBuf(id),
                            transports: ["internal"]
                        })),
                    userVerification: "required",
                    timeout: 60000
                }
            });

        if (!credential) throw new Error("no credential");

        if (fingerprintSubmit) {
            fingerprintSubmit.textContent = "Verifying…";
        }

        socket.emit(
            "join-verify-fingerprint",
            {
                phone: request.phone,
                assertion: {
                    credentialId: fpBufToB64url(credential.rawId),
                    authenticatorData: fpBufToB64url(credential.response.authenticatorData),
                    clientDataJSON: fpBufToB64url(credential.response.clientDataJSON),
                    signature: fpBufToB64url(credential.response.signature)
                }
            }
        );

    } catch (err) {

        resetFingerprintSubmit();

        const cancelled = err && err.name === "NotAllowedError";

        if (!(isAuto && cancelled)) {
            showFingerprintMsg(fingerprintErrorMessage(err));
        }
    }
}

socket.on(
    "two-step-fingerprint-required",
    (options = {}) => {

        resetJoinButton();

        // if the PIN was just asked for, that step is done
        closeTwoStepPinModal();

        pendingFingerprint = options;

        openFingerprintModal();
        runFingerprintLogin(true);
    }
);

socket.on(
    "two-step-fingerprint-incorrect",
    ({ reason, challenge } = {}) => {

        // the server spent the old challenge and sent a fresh one
        if (pendingFingerprint && challenge) {
            pendingFingerprint.challenge = challenge;
        }

        resetFingerprintSubmit();

        if (reason === "unknown-device") {
            showFingerprintMsg(
                "This device isn't set up for this account's fingerprint lock. " +
                "Sign in from a device you set it up on, or link this one with a QR code."
            );
        } else if (reason === "expired") {
            showFingerprintMsg("That took too long. Tap the button to try again.");
        } else {
            showFingerprintMsg("That fingerprint didn't check out. Try again.");
        }
    }
);

if (fingerprintSubmit) {
    fingerprintSubmit.addEventListener("click", () => runFingerprintLogin(false));
}

if (closeFingerprintModalBtn) {
    closeFingerprintModalBtn.addEventListener("click", () => {
        closeFingerprintModal();
        resetJoinButton();
    });
}

if (fingerprintBackdrop) {
    fingerprintBackdrop.addEventListener("click", () => {
        closeFingerprintModal();
        resetJoinButton();
    });
}


// ============================================================
// FORGOT NAME (looks up the name saved against a phone number)
// ============================================================

function openForgotNameModal() {

    if (!forgotNameModal) return;

    if (forgotPhoneInput) {
        forgotPhoneInput.value = phoneInput ? phoneInput.value.trim() : "";
    }

    if (forgotNameMsg) {
        forgotNameMsg.classList.add("hidden");
        forgotNameMsg.textContent = "";
    }

    forgotNameModal.classList.remove("hidden");

    if (forgotPhoneInput) forgotPhoneInput.focus();
}

function closeForgotNameModal() {
    if (forgotNameModal) forgotNameModal.classList.add("hidden");
}

if (forgotNameBtn) {
    forgotNameBtn.addEventListener("click", openForgotNameModal);
}

if (closeForgotModal) {
    closeForgotModal.addEventListener("click", closeForgotNameModal);
}

if (forgotNameBackdrop) {
    forgotNameBackdrop.addEventListener("click", closeForgotNameModal);
}

function submitForgotName() {

    if (!forgotPhoneInput) return;

    const phone = forgotPhoneInput.value.trim();

    if (!phone) {
        if (forgotNameMsg) {
            forgotNameMsg.textContent = "Enter the phone number you used before.";
            forgotNameMsg.classList.remove("hidden");
        }
        return;
    }

    if (!isValidKenyanMobile(phone)) {
        if (forgotNameMsg) {
            forgotNameMsg.textContent = "Enter a valid Safaricom or Airtel Kenya number (e.g. 0722 123 456).";
            forgotNameMsg.classList.remove("hidden");
        }
        return;
    }

    if (forgotNameMsg) {
        forgotNameMsg.classList.add("hidden");
        forgotNameMsg.textContent = "";
    }

    if (forgotNameSubmit) {
        forgotNameSubmit.disabled = true;
        forgotNameSubmit.textContent = "Looking…";
    }

    socket.emit("forgot-name", { phone });
}

if (forgotNameSubmit) {
    forgotNameSubmit.addEventListener("click", submitForgotName);
}

if (forgotPhoneInput) {

    forgotPhoneInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") submitForgotName();
    });

}

socket.on("name-lookup-result", ({ found, name, phone }) => {

    if (forgotNameSubmit) {
        forgotNameSubmit.disabled = false;
        forgotNameSubmit.textContent = "Find my name";
    }

    if (found && name) {

        if (nameInput) nameInput.value = name;
        if (phoneInput) phoneInput.value = phone || (forgotPhoneInput ? forgotPhoneInput.value.trim() : "");

        closeForgotNameModal();

        showNiceAlert(
            `Found it — welcome back, ${name}!`,
            { title: "Name found", icon: "fa-circle-check" }
        );

    } else if (forgotNameMsg) {

        forgotNameMsg.textContent = "We couldn't find a name saved for that phone number.";
        forgotNameMsg.classList.remove("hidden");

    }

});


// ============================================================
// CREATE ACCOUNT (registers a name against a phone number so "Join"
// and "Forgot your name?" can find it later; refuses to create
// a duplicate if that phone number is already registered)
// ============================================================

function openCreateAccountModal() {

    if (!createAccountModal) return;

    if (createAccountNameInput) {
        createAccountNameInput.value = nameInput ? nameInput.value.trim() : "";
    }

    if (createAccountPhoneInput) {
        createAccountPhoneInput.value = phoneInput ? phoneInput.value.trim() : "";
    }

    if (createAccountMsg) {
        createAccountMsg.classList.add("hidden");
        createAccountMsg.textContent = "";
    }

    createAccountModal.classList.remove("hidden");

    if (createAccountNameInput) createAccountNameInput.focus();
}

function closeCreateAccountModal() {
    if (createAccountModal) createAccountModal.classList.add("hidden");
}

if (createAccountBtn) {
    createAccountBtn.addEventListener("click", openCreateAccountModal);
}

if (closeCreateAccountModalBtn) {
    closeCreateAccountModalBtn.addEventListener("click", closeCreateAccountModal);
}

if (createAccountBackdrop) {
    createAccountBackdrop.addEventListener("click", closeCreateAccountModal);
}

function resetCreateAccountSubmit() {

    if (!createAccountSubmit) return;

    createAccountSubmit.disabled = false;
    createAccountSubmit.textContent = "Create account";
}

function submitCreateAccount() {

    if (!createAccountNameInput || !createAccountPhoneInput) return;

    const name = createAccountNameInput.value.trim();
    const phone = createAccountPhoneInput.value.trim();

    if (!name || !phone) {

        if (createAccountMsg) {
            createAccountMsg.textContent = "Enter both your name and phone number.";
            createAccountMsg.classList.remove("hidden");
        }

        return;
    }

    if (!isValidKenyanMobile(phone)) {

        if (createAccountMsg) {
            createAccountMsg.textContent = "Enter a valid Safaricom or Airtel Kenya number (e.g. 0722 123 456).";
            createAccountMsg.classList.remove("hidden");
        }

        createAccountPhoneInput.focus();
        return;
    }

    if (createAccountMsg) {
        createAccountMsg.classList.add("hidden");
        createAccountMsg.textContent = "";
    }

    if (createAccountSubmit) {
        createAccountSubmit.disabled = true;
        createAccountSubmit.textContent = "Creating…";
    }

    socket.emit("create-account", { name, phone });
}

if (createAccountSubmit) {
    createAccountSubmit.addEventListener("click", submitCreateAccount);
}

if (createAccountNameInput) {

    createAccountNameInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") submitCreateAccount();
    });

}

if (createAccountPhoneInput) {

    createAccountPhoneInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") submitCreateAccount();
    });

}

socket.on("account-created", ({ name, phone } = {}) => {

    if (pendingSilentAutoRecreate) {

        pendingSilentAutoRecreate = false;

        // this device's account just got quietly re-registered after
        // the server lost its copy - finish signing in the same way
        // the original auto sign-in would have, with none of the
        // "account created" UI for something the user didn't ask to do
        if (name) localStorage.setItem("siteChatName", name);
        if (phone) localStorage.setItem("siteChatPhone", phone);

        join();
        return;

    }

    resetCreateAccountSubmit();
    closeCreateAccountModal();

    // carry the new account straight into the join fields so the
    // person can just hit "Join Site Chat" next
    if (nameInput && name) nameInput.value = name;
    if (phoneInput && phone) phoneInput.value = phone;

    // and remember it locally too, so the NEXT time they open the
    // site (new tab, closed browser, etc.) the join screen already
    // has it filled in / auto-signs them straight in
    if (name) localStorage.setItem("siteChatName", name);
    if (phone) localStorage.setItem("siteChatPhone", phone);

    showNiceAlert(
        `Account created — welcome, ${name}! Tap "Join Site Chat" to get started.`,
        { title: "Account created", icon: "fa-circle-check" }
    );

});

socket.on("account-exists", ({ name, phone } = {}) => {

    if (pendingSilentAutoRecreate) {

        // rare race: the account reappeared (another request recreated
        // it) between our "not found" and now - just sign in with it
        pendingSilentAutoRecreate = false;

        if (name) localStorage.setItem("siteChatName", name);
        if (phone) localStorage.setItem("siteChatPhone", phone);

        join();
        return;

    }

    resetCreateAccountSubmit();
    closeCreateAccountModal();

    // don't overwrite an existing account - just point them at Join,
    // pre-filling what we already know so it's a single tap
    if (phoneInput && phone) phoneInput.value = phone;
    if (nameInput && name) nameInput.value = name;

    showNiceAlert(
        `An account with that phone number already exists${name ? ` (${name})` : ""}. Please join the chat instead.`,
        { title: "Account already exists", icon: "fa-user-check" }
    );

});

socket.on("account-create-error", ({ message } = {}) => {

    if (pendingSilentAutoRecreate) {

        // couldn't even silently recreate it - give up quietly-trying
        // and fall back to the normal manual "account needed" flow
        pendingSilentAutoRecreate = false;

        resetJoinButton();
        localStorage.removeItem("siteChatName");
        localStorage.removeItem("siteChatPhone");

        if (joinScreen) joinScreen.classList.remove("hidden");
        if (app) app.classList.add("hidden");

        showNiceAlert(
            "We couldn't automatically sign you back in. Please create a new account or check your phone number.",
            { title: "Account needed", icon: "fa-user-lock" }
        );

        return;

    }

    resetCreateAccountSubmit();

    if (createAccountMsg) {
        createAccountMsg.textContent = message || "Something went wrong. Please try again.";
        createAccountMsg.classList.remove("hidden");
    }

});



// ============================================================
// JOINED
// ============================================================

socket.on(
    "joined",
    (payload) => {

        if (autoSigninTimeout) {
            clearTimeout(autoSigninTimeout);
            autoSigninTimeout = null;
        }

        closeTwoStepPinModal();
        closeFingerprintModal();

        me = payload;

        if (meName) {

            meName.textContent =
                `You: ${me.name}`;

        }

        if (accountName) {

            accountName.textContent =
                me.name;

        }

        if (accountAvatarInner) {

            accountAvatarInner.innerHTML =
                avatarMarkup(
                    me.name,
                    myAvatar
                );

        }

        if (
            myAvatar &&
            socket.connected
        ) {

            // re-tell the server about our saved picture on every
            // (re)join, since presence is in-memory only and resets
            // per connection
            socket.emit(
                "set-avatar",
                myAvatar
            );

        }

        if (joinScreen) {

            joinScreen.classList.add(
                "hidden"
            );

        }

        if (app) {

            app.classList.remove(
                "hidden"
            );

        }

        refreshPeopleList();

        requestChatPreviews();

        maybeShowJoinGroupInviteModal();
        maybeOpenChatFromLink();

    }
);


// ============================================================
// RECONNECT / FAST PRESENCE REFRESH
// ============================================================
//
// Two separate problems used to make "online" status go stale after
// leaving and coming back to the chat:
//
// 1. Mobile browsers (and plain network blips) drop the underlying
//    socket when the tab is backgrounded/the phone is locked.
//    Socket.IO reconnects the transport automatically, but this app
//    never re-sent "join" on that reconnect - so the server never
//    put the user back into onlineChatUsers, and nobody's list
//    would show them online again until a full page reload.
//
// 2. Even for the other person's client (already online, connection
//    never dropped), there was nothing that asked the server for a
//    fresh list the moment you came back to the tab, so a stale
//    snapshot could sit around for a while.
//
// This fixes both: re-join automatically on every reconnect after
// the first, and ask for a fresh user list as soon as the tab
// becomes visible again.

let hasJoinedOnce = false;

socket.on(
    "joined",
    () => {
        hasJoinedOnce = true;
    }
);

socket.on(
    "connect",
    () => {

        if (hasJoinedOnce) {

            // This is a reconnect (not the very first connection) -
            // the server has no memory of us on this new socket, so
            // rejoin with the same name to restore our presence.
            join();

        }

    }
);

document.addEventListener(
    "visibilitychange",
    () => {

        if (
            document.visibilityState === "visible" &&
            me &&
            socket.connected
        ) {

            refreshPeopleList();

        }

    }
);

// ---- go offline the instant the tab is actually closed/navigated
// away from, rather than staying "online" for other people until
// Socket.IO's own ping-timeout notices the connection is gone ----
//
// A dropped connection (network blip, phone locking) should NOT
// immediately mark someone offline - it might just be a blip, and
// the reconnect logic above already handles coming back from that.
// But an intentional close (closing the tab, navigating away) should
// mark them offline right away, so a friend reopening the app later
// sees accurate presence instead of a stale "online" from a session
// that's actually long gone.
//
// "pagehide" is the reliable one for this (unlike "beforeunload",
// it fires on mobile Safari and on tab close, and also on bfcache
// navigation - handled below via "pageshow").
window.addEventListener(
    "pagehide",
    (e) => {

        // if the page is only going into the back/forward cache (the
        // user might come straight back with the back button), leave
        // the connection alone - closing it here would incorrectly
        // mark them offline for a page that isn't really gone
        if (e.persisted) return;

        if (socket.connected) {
            socket.disconnect();
        }

    }
);

// if the page IS restored from the back/forward cache, the socket
// from before may have been closed by the browser anyway - reconnect
// so presence comes back instead of silently staying disconnected
window.addEventListener(
    "pageshow",
    (e) => {

        if (e.persisted && !socket.connected) {
            socket.connect();
        }

    }
);


// ============================================================
// SYSTEM MESSAGES (server-wide join/leave notices, e.g.
// "X joined the chat" / "X left the chat") - shown as a brief
// toast rather than dropped into whichever chat happens to be
// open, since these aren't about any one conversation.
// ============================================================

// "joined / left the chat" notices are not shown


// ============================================================
// USER LIST / PRESENCE
// ============================================================

socket.on(
    "user-list",
    (list) => {

        Object.keys(usersOnline)
            .forEach(
                key =>
                    delete usersOnline[key]
            );


        list.forEach(
            (u) => {

                if (
                    !me ||
                    u.id === me.id
                ) {
                    return;
                }

                usersOnline[u.id] = u;

                if (friendIds.has(u.id)) {

                    cacheFriendProfile(u);

                }

            }
        );


        renderFriendsList();

        updateCounts();


        // Refresh Find Friend only if it is really open
        if (
            findFriendPanel &&
            !findFriendPanel.classList.contains(
                "hidden"
            ) &&
            findFriendPanel.style.display !== "none"
        ) {

            renderAllUsers(
                friendSearchInput
                    ? friendSearchInput.value
                    : ""
            );

        }

    }
);


// ============================================================
// RENDER LEFT FRIEND LIST
// ============================================================

function renderFriendsList() {

    if (!userListEl) return;

    syncChatHeaderPhone();
    updateDocumentTitleBadge();

    userListEl.innerHTML = "";

    // Show every friend we know about - online friends use the live
    // usersOnline data (name/avatar can change, gets the green dot),
    // offline friends fall back to the last cached profile we have
    // for them so they don't just vanish from the list. Online
    // friends are listed first.
    const onlineList = [];
    const offlineList = [];

    friendIds.forEach(
        (friendId) => {

            const live =
                usersOnline[friendId];

            if (live) {

                onlineList.push(
                    { ...live, online: true }
                );

                return;

            }

            const cached =
                friendProfiles[friendId];

            offlineList.push({
                id: friendId,
                name:
                    cached ?
                        cached.name :
                        "Unknown",
                avatar:
                    cached ?
                        cached.avatar :
                        null,
                online: false
            });

        }
    );

    const allFriends =
        [...onlineList, ...offlineList];

    // most recent conversation first, like WhatsApp; chats with no
    // messages yet keep the online-first order underneath
    allFriends.sort((a, b) => chatLastActivityAt(b.id) - chatLastActivityAt(a.id));


    allFriends.forEach(
        (u) => {

            const item =
                document.createElement(
                    "div"
                );

            item.className =
                "friend-item" +
                (u.online ? "" : " offline");

            item.dataset.id =
                u.id;


            const phone = formatPhoneDisplay(u.phone || getPersonPhone(u.id));
            const previewText = chatListPreviewText(u.id, false);
            const previewInfo = getChatPreview(u.id);
            const unread = unreadCounts[u.id] || 0;

            item.classList.toggle("has-unread", !!unread);

            item.innerHTML = `

                <div class="friend-avatar">

                    ${avatarMarkup(
                        u.name,
                        u.avatar
                    )}

                    ${
                        u.online
                            ? '<span class="friend-online-dot"></span>'
                            : ""
                    }

                </div>


                <div class="friend-details">

                    <div class="chat-row-top">

                        <strong class="friend-name">${escapeHtml(u.name)}</strong>

                        ${phone ? `<span class="friend-phone">${escapeHtml(phone)}</span>` : ""}

                        <span class="chat-row-time${unread ? " unread" : ""}">${previewInfo ? escapeHtml(formatChatListTime(previewInfo.at)) : ""}</span>

                    </div>

                    <div class="chat-row-bottom">

                        <span class="friend-status chat-row-preview${previewText ? "" : (u.online ? " online" : "")}${unread ? " unread" : ""}">${previewText ? escapeHtml(previewText) : (u.online ? "Online" : "Offline")}</span>

                        ${unread ? `<span class="unread-badge">${unread > 99 ? "99+" : unread}</span>` : ""}

                    </div>

                </div>

            `;


            if (
                activeChat &&
                activeChat.id === u.id
            ) {

                item.classList.add(
                    "active"
                );

            }


            item.addEventListener(
                "click",
                () => {

                    openChat(
                        u.id,
                        u.name
                    );

                }
            );


            userListEl.appendChild(
                item
            );

        }
    );


    if (
        friendIds.size === 0
    ) {

        userListEl.innerHTML = `

            <div class="no-friends">

                <div class="no-friends-icon">
                    👥
                </div>

                <strong>
                    No friends yet
                </strong>

                <span>
                    Find someone to start chatting.
                </span>

            </div>

        `;

    }

}


// ============================================================
// GROUPS
// ============================================================

function renderGroupsList() {

    if (!groupsListEl) return;

    groupsListEl.innerHTML = "";

    updateDocumentTitleBadge();

    Array.from(myGroups.values())
        .sort((a, b) => chatLastActivityAt(b.id) - chatLastActivityAt(a.id))
        .forEach(group => {

        const item = document.createElement("div");
        item.className = "friend-item group-item";
        item.dataset.id = group.id;

        const onlineCount =
            group.memberIds.filter(id => id === (me && me.id) || usersOnline[id]).length;

        const gPreviewText = chatListPreviewText(group.id, true);
        const gPreviewInfo = getChatPreview(group.id);
        const gUnread = unreadCounts[group.id] || 0;

        item.classList.toggle("has-unread", !!gUnread);

        item.innerHTML = `

            <div class="friend-avatar">
                ${avatarMarkup(group.name, group.icon || null)}
            </div>

            <div class="friend-details">

                <div class="chat-row-top">

                    <strong class="friend-name">${escapeHtml(group.name)}</strong>

                    <span class="chat-row-time${gUnread ? " unread" : ""}">${gPreviewInfo ? escapeHtml(formatChatListTime(gPreviewInfo.at)) : ""}</span>

                </div>

                <div class="chat-row-bottom">

                    <span class="friend-status chat-row-preview${gUnread ? " unread" : ""}">${gPreviewText
                        ? escapeHtml(gPreviewText)
                        : `${group.memberIds.length} members${onlineCount > 1 ? ` · ${onlineCount} online` : ""}`}</span>

                    ${gUnread ? `<span class="unread-badge">${gUnread > 99 ? "99+" : gUnread}</span>` : ""}

                </div>

            </div>

        `;

        if (activeChat && activeChat.id === group.id) {
            item.classList.add("active");
        }

        item.addEventListener("click", () => openChat(group.id, group.name, group));

        groupsListEl.appendChild(item);
    });

}

function upsertGroup(group) {

    if (!group || !group.id) return;

    myGroups.set(group.id, group);
    renderGroupsList();

    // keep the open chat's own copy of member/admin ids fresh too,
    // so the header ("N members") and Group Info modal stay accurate
    if (activeChat && activeChat.id === group.id) {
        activeChat.memberIds = group.memberIds;
        activeChat.adminIds = group.adminIds;
        activeChat.icon = group.icon || null;
        activeChat.description = group.description || "";
        activeChat.adminsOnlyMessages = !!group.adminsOnlyMessages;

        if (chatStatus) chatStatus.textContent = `${group.memberIds.length} members`;
        if (chatWith) chatWith.textContent = group.name;

        updateAdminsOnlyComposerLock();
        renderGroupInfoModal();
    }
}

socket.on("my-groups", (groups) => {

    myGroups.clear();
    (groups || []).forEach(g => myGroups.set(g.id, g));
    renderGroupsList();

    // right after sign-in: fetch each chat's last message + unread count
    // and get ready to ask for notification permission
    requestChatPreviews();
    armNotificationPermissionPrompt();

});

socket.on("group-created", (group) => upsertGroup(group));
socket.on("group-updated", (group) => upsertGroup(group));

socket.on("group-error", ({ message } = {}) => {
    showNiceAlert(message || "That group action wasn't allowed.", { title: "Group", icon: "fa-user-group" });
});

socket.on("left-group", ({ groupId } = {}) => {

    myGroups.delete(groupId);
    renderGroupsList();

    if (activeChat && activeChat.id === groupId) {
        closeGroupInfoModal();
        activeChat = null;
        if (chatWith) chatWith.textContent = "Select a friend";
        if (chatStatus) chatStatus.textContent = "Choose someone from your friends";
        if (composer) composer.hidden = true;
        if (headerActions) headerActions.hidden = true;
        if (messagesEl) messagesEl.innerHTML = "";
    }

});

socket.on("removed-from-group", ({ groupId } = {}) => {

    const group = myGroups.get(groupId);

    myGroups.delete(groupId);
    renderGroupsList();

    if (activeChat && activeChat.id === groupId) {
        closeGroupInfoModal();
        activeChat = null;
        if (chatWith) chatWith.textContent = "Select a friend";
        if (chatStatus) chatStatus.textContent = "Choose someone from your friends";
        if (composer) composer.hidden = true;
        if (headerActions) headerActions.hidden = true;
        if (messagesEl) messagesEl.innerHTML = "";
    }

    if (group) showNiceAlert(`You were removed from "${group.name}".`, { title: "Group", icon: "fa-user-group" });

});


// ------------------------------------------------------
// NEW GROUP MODAL
// ------------------------------------------------------

const newGroupModal = document.getElementById("newGroupModal");
const newGroupNameInput = document.getElementById("newGroupNameInput");
const newGroupMembersList = document.getElementById("newGroupMembersList");
const createGroupBtn = document.getElementById("createGroupBtn");
const closeNewGroupModal = document.getElementById("closeNewGroupModal");

// people this user could plausibly add - known friends plus anyone
// currently online, de-duplicated
function candidateMembers() {

    const byId = new Map();

    friendIds.forEach(id => {
        const live = usersOnline[id];
        const cached = friendProfiles[id];
        byId.set(id, { id, name: (live && live.name) || (cached && cached.name) || "Unknown" });
    });

    Object.values(usersOnline).forEach(u => byId.set(u.id, { id: u.id, name: u.name }));

    return Array.from(byId.values());
}

function openNewGroupModal() {

    if (!newGroupModal) return;

    if (newGroupNameInput) newGroupNameInput.value = "";

    const selected = new Set();

    function renderList() {

        if (!newGroupMembersList) return;

        const people = candidateMembers();

        newGroupMembersList.innerHTML =
            people.length
                ? people.map(p => `
                    <label class="modal-picker-item">
                        <input type="checkbox" data-id="${p.id}" ${selected.has(p.id) ? "checked" : ""}>
                        ${escapeHtml(p.name)}
                    </label>
                `).join("")
                : '<div class="add-participant-empty">No friends or online users to add yet.</div>';

        newGroupMembersList.querySelectorAll("input[type=checkbox]").forEach(box => {
            box.addEventListener("change", () => {
                if (box.checked) selected.add(box.dataset.id);
                else selected.delete(box.dataset.id);
            });
        });
    }

    renderList();

    if (createGroupBtn) {

        createGroupBtn.onclick = () => {

            const name = (newGroupNameInput && newGroupNameInput.value.trim()) || "New Group";

            if (!selected.size) {
                showNiceAlert("Pick at least one member for the group.", { title: "New group", icon: "fa-user-group" });
                return;
            }

            socket.emit("create-group", { name, memberIds: Array.from(selected) });
            newGroupModal.classList.add("hidden");
        };
    }

    newGroupModal.classList.remove("hidden");
}

if (newGroupBtn) newGroupBtn.addEventListener("click", openNewGroupModal);
if (closeNewGroupModal) closeNewGroupModal.addEventListener("click", () => newGroupModal.classList.add("hidden"));


// ------------------------------------------------------
// GROUP INFO MODAL (members, add members, leave)
// ------------------------------------------------------

const groupInfoModal = document.getElementById("groupInfoModal");
const groupInfoName = document.getElementById("groupInfoName");
const groupInfoMembersList = document.getElementById("groupInfoMembersList");
const groupInfoAddMembersBtn = document.getElementById("groupInfoAddMembersBtn");
const groupInfoLeaveBtn = document.getElementById("groupInfoLeaveBtn");
const closeGroupInfoModal_ = document.getElementById("closeGroupInfoModal");

// group icon / description / admin-only toggle / invite link / media gallery
const groupInfoIconInner = document.getElementById("groupInfoIconInner");
const groupInfoIconEditBadge = document.getElementById("groupInfoIconEditBadge");
const groupIconInput = document.getElementById("groupIconInput");
const groupInfoDescriptionText = document.getElementById("groupInfoDescriptionText");
const groupInfoEditDescriptionBtn = document.getElementById("groupInfoEditDescriptionBtn");
const groupInfoDescriptionEdit = document.getElementById("groupInfoDescriptionEdit");
const groupDescriptionInput = document.getElementById("groupDescriptionInput");
const groupDescriptionCancelBtn = document.getElementById("groupDescriptionCancelBtn");
const groupDescriptionSaveBtn = document.getElementById("groupDescriptionSaveBtn");
const groupAdminsOnlyRow = document.getElementById("groupAdminsOnlyRow");
const groupAdminsOnlyToggle = document.getElementById("groupAdminsOnlyToggle");
const groupInviteCopyBtn = document.getElementById("groupInviteCopyBtn");
const groupInviteResetBtn = document.getElementById("groupInviteResetBtn");
const groupInfoMediaGallery = document.getElementById("groupInfoMediaGallery");
const adminsOnlyBanner = document.getElementById("adminsOnlyBanner");
const mentionDropdown = document.getElementById("mentionDropdown");
const joinGroupInviteModal = document.getElementById("joinGroupInviteModal");
const joinGroupInviteText = document.getElementById("joinGroupInviteText");
const joinGroupInviteBtn = document.getElementById("joinGroupInviteBtn");
const closeJoinGroupInviteModal = document.getElementById("closeJoinGroupInviteModal");

// display initial (matches how other avatars in this app fall back
// to a letter when there's no uploaded image)
function renderGroupIcon(group) {

    if (!groupInfoIconInner) return;

    if (group && group.icon) {
        groupInfoIconInner.style.backgroundImage = `url("${group.icon}")`;
        groupInfoIconInner.textContent = "";
        groupInfoIconInner.classList.add("has-image");
    } else {
        groupInfoIconInner.style.backgroundImage = "";
        groupInfoIconInner.classList.remove("has-image");
        groupInfoIconInner.textContent = (group && group.name ? group.name.trim()[0] : "G").toUpperCase();
    }
}

if (groupInfoIconEditBadge && groupIconInput) {

    groupInfoIconEditBadge.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        groupIconInput.click();
    });
}

if (groupIconInput) {

    groupIconInput.addEventListener("change", async () => {

        const file = groupIconInput.files && groupIconInput.files[0];
        if (!file || !activeChat || !activeChat.isGroup) return;

        if (!file.type.startsWith("image/")) {
            showNiceAlert("Please choose an image file for the group icon.", { title: "Group icon", icon: "fa-image" });
            groupIconInput.value = "";
            return;
        }

        const formData = new FormData();
        formData.append("file", file);

        try {

            const res = await fetch("/upload", { method: "POST", body: formData });
            const data = await res.json();

            if (!data || !data.url) {
                showNiceAlert("Couldn't upload that image. Please try a different file.", { title: "Upload failed", icon: "fa-image" });
                return;
            }

            socket.emit("set-group-icon", { groupId: activeChat.id, iconUrl: data.url });

        } catch (error) {
            showNiceAlert("Couldn't upload that image right now.", { title: "Upload failed", icon: "fa-image" });
        } finally {
            groupIconInput.value = "";
        }
    });
}

// ---- description ----

function showGroupDescriptionEditor(show) {

    if (groupInfoDescriptionEdit) groupInfoDescriptionEdit.classList.toggle("hidden", !show);
    if (groupInfoDescriptionText) groupInfoDescriptionText.classList.toggle("hidden", show);

    if (show && groupDescriptionInput && activeChat) {
        groupDescriptionInput.value = activeChat.description || "";
        groupDescriptionInput.focus();
    }
}

if (groupInfoEditDescriptionBtn) {
    groupInfoEditDescriptionBtn.addEventListener("click", () => showGroupDescriptionEditor(true));
}

if (groupDescriptionCancelBtn) {
    groupDescriptionCancelBtn.addEventListener("click", () => showGroupDescriptionEditor(false));
}

if (groupDescriptionSaveBtn) {

    groupDescriptionSaveBtn.addEventListener("click", () => {

        if (!activeChat || !activeChat.isGroup) return;

        socket.emit("set-group-description", {
            groupId: activeChat.id,
            description: (groupDescriptionInput && groupDescriptionInput.value.trim()) || ""
        });

        showGroupDescriptionEditor(false);
    });
}

// ---- admin-only sending toggle ----

if (groupAdminsOnlyToggle) {

    groupAdminsOnlyToggle.addEventListener("change", () => {

        if (!activeChat || !activeChat.isGroup) return;

        socket.emit("set-group-send-permission", {
            groupId: activeChat.id,
            adminsOnly: groupAdminsOnlyToggle.checked
        });
    });
}

function updateAdminsOnlyComposerLock() {

    const locked =
        !!(activeChat && activeChat.isGroup && activeChat.adminsOnlyMessages &&
            me && !activeChat.adminIds.includes(me.id));

    if (adminsOnlyBanner) adminsOnlyBanner.classList.toggle("hidden", !locked);

    [textInput, sendBtn, attachBtn, micBtn, emojiBtn].forEach((el) => {
        if (el) el.disabled = locked;
    });
}

// ---- invite link ----

let pendingInviteAction = null; // "copy" | "reset"

if (groupInviteCopyBtn) {

    groupInviteCopyBtn.addEventListener("click", () => {

        if (!activeChat || !activeChat.isGroup) return;

        pendingInviteAction = "copy";
        socket.emit("get-group-invite", { groupId: activeChat.id });
    });
}

if (groupInviteResetBtn) {

    groupInviteResetBtn.addEventListener("click", async () => {

        if (!activeChat || !activeChat.isGroup) return;

        const ok = await showNiceConfirm("Reset the invite link? The old link will stop working.", {
            title: "Reset invite link",
            icon: "fa-link-slash",
            confirmText: "Reset link"
        });
        if (!ok) return;

        pendingInviteAction = "copy";
        socket.emit("revoke-group-invite", { groupId: activeChat.id });
    });
}

socket.on("group-invite", ({ groupId, code } = {}) => {

    if (!code) return;

    const link = `${PUBLIC_SITE_URL}/?invite=${encodeURIComponent(code)}`;

    if (pendingInviteAction === "copy") {

        if (navigator.clipboard) {
            navigator.clipboard.writeText(link)
                .then(() => showNiceAlert("Invite link copied to clipboard.", { title: "Invite link", icon: "fa-link" }))
                .catch(() => showNiceAlert(link, { title: "Invite link", icon: "fa-link" }));
        } else {
            showNiceAlert(link, { title: "Invite link", icon: "fa-link" });
        }
    }

    pendingInviteAction = null;
});

// opened from a link-a-device QR scanned with the phone's own camera
// app (?linkdevice=CODE): a signed-out device redeems the code and
// signs straight in, same as scanning it inside the app
(function checkForLinkDeviceInUrl() {

    const params = new URLSearchParams(location.search);
    const raw = params.get("linkdevice");
    if (!raw) return;

    const code = raw.trim().toUpperCase();

    // clean it out of the address bar so a refresh doesn't reuse it
    window.history.replaceState({}, "", window.location.pathname);

    // signed-in devices are handled from Settings > Linked devices
    if (localStorage.getItem("siteChatName") && localStorage.getItem("siteChatPhone")) return;

    const redeem = () => socket.emit("redeem-device-link-code", { code });

    if (socket.connected) redeem();
    else socket.once("connect", redeem);

})();

// joining via a shared invite link (?invite=CODE in the URL)
let pendingInviteCode = null;

(function checkForInviteLinkInUrl() {

    const params = new URLSearchParams(location.search);
    const code = params.get("invite");
    if (code) pendingInviteCode = code;
})();

function maybeShowJoinGroupInviteModal() {

    if (!pendingInviteCode || !joinGroupInviteModal) return;

    if (joinGroupInviteText) {
        joinGroupInviteText.textContent = "You've been invited to join a group on Site Chat.";
    }

    joinGroupInviteModal.classList.remove("hidden");
}

if (joinGroupInviteBtn) {

    joinGroupInviteBtn.addEventListener("click", () => {

        if (pendingInviteCode) socket.emit("join-group-via-invite", { code: pendingInviteCode });

        if (joinGroupInviteModal) joinGroupInviteModal.classList.add("hidden");

        // clean the invite param out of the url so refreshing doesn't
        // re-prompt to join the same group again
        pendingInviteCode = null;
        history.replaceState(null, "", location.pathname);
    });
}

if (closeJoinGroupInviteModal) {

    closeJoinGroupInviteModal.addEventListener("click", () => {
        if (joinGroupInviteModal) joinGroupInviteModal.classList.add("hidden");
        pendingInviteCode = null;
        history.replaceState(null, "", location.pathname);
    });
}

// ---- shared media gallery ----

function renderGroupMediaGallery() {

    if (!groupInfoMediaGallery || !activeChat || !activeChat.isGroup) return;

    const list = conversations[activeChat.id] || [];

    const mediaMsgs =
        list.filter(m =>
            m.attachment &&
            !m.deletedForEveryone &&
            ["image", "video", "gif", "document"].includes(m.attachment.kind || "document")
        );

    if (!mediaMsgs.length) {
        groupInfoMediaGallery.innerHTML = '<div class="group-media-empty">Nothing shared yet.</div>';
        return;
    }

    groupInfoMediaGallery.innerHTML =
        mediaMsgs.slice(-24).reverse().map((m) => {

            const a = m.attachment;

            if (a.kind === "image" || a.kind === "gif") {
                return `<div class="group-media-item" data-jump-id="${m.id}"><img src="${a.url}" loading="lazy" alt=""></div>`;
            }

            if (a.kind === "video") {
                return `<div class="group-media-item group-media-file" data-jump-id="${m.id}"><i class="fa-solid fa-video"></i></div>`;
            }

            return `<div class="group-media-item group-media-file" data-jump-id="${m.id}"><i class="fa-solid fa-file"></i><span>${escapeHtml((a.name || "Document").slice(0, 16))}</span></div>`;
        }).join("");

    groupInfoMediaGallery.querySelectorAll("[data-jump-id]").forEach((el) => {
        el.addEventListener("click", () => {
            closeGroupInfoModal();
            jumpToMessage(el.dataset.jumpId);
        });
    });
}

function closeGroupInfoModal() {
    if (groupInfoModal) groupInfoModal.classList.add("hidden");
}

function renderGroupInfoModal() {

    if (!groupInfoModal || groupInfoModal.classList.contains("hidden")) return;
    if (!activeChat || !activeChat.isGroup) return;

    const isAdmin = activeChat.adminIds.includes(me.id);

    if (groupInfoName) groupInfoName.textContent = activeChat.name;

    renderGroupIcon(activeChat);
    if (groupInfoIconEditBadge) groupInfoIconEditBadge.classList.toggle("hidden", !isAdmin);

    // description
    showGroupDescriptionEditor(false);
    if (groupInfoDescriptionText) {
        groupInfoDescriptionText.textContent =
            activeChat.description ||
            (isAdmin ? "Add a group description" : "No description yet");
        groupInfoDescriptionText.classList.toggle("group-info-description-empty", !activeChat.description);
    }
    if (groupInfoEditDescriptionBtn) groupInfoEditDescriptionBtn.classList.toggle("hidden", !isAdmin);

    // admin-only ("announcement group") toggle
    if (groupAdminsOnlyRow) groupAdminsOnlyRow.classList.toggle("hidden", !isAdmin);
    if (groupAdminsOnlyToggle) groupAdminsOnlyToggle.checked = !!activeChat.adminsOnlyMessages;

    // invite link reset is admin-only; anyone in the group can copy it
    if (groupInviteResetBtn) groupInviteResetBtn.classList.toggle("hidden", !isAdmin);

    if (groupInfoMembersList) {

        groupInfoMembersList.innerHTML =
            activeChat.memberIds.map(id => {

                const isMe = id === me.id;
                const profile = usersOnline[id] || friendProfiles[id] || null;
                const label = isMe ? "You" : ((profile && profile.name) || id);
                const avatarUrl = isMe ? (myAvatar || (profile && profile.avatar) || null) : (profile && profile.avatar) || null;
                const memberIsAdmin = activeChat.adminIds.includes(id);
                const role = memberIsAdmin ? "Admin" : "";

                return `
                    <div class="modal-picker-item">
                        <span class="modal-picker-avatar">${avatarMarkup(label, avatarUrl)}</span>
                        <span class="modal-picker-label">${escapeHtml(label)}</span>
                        ${role ? `<span class="modal-picker-role">${role}</span>` : ""}
                        ${
                            isAdmin && !isMe
                                ? `<button type="button" class="modal-picker-admin" data-toggle-admin-id="${id}" data-is-admin="${memberIsAdmin}" title="${memberIsAdmin ? "Remove as admin" : "Make group admin"}"><i class="fa-solid ${memberIsAdmin ? "fa-user-shield" : "fa-shield-halved"}"></i></button>`
                                : ""
                        }
                        ${
                            isAdmin && !isMe
                                ? `<button type="button" class="modal-picker-remove" data-remove-id="${id}" title="Remove from group"><i class="fa-solid fa-user-minus"></i></button>`
                                : ""
                        }
                    </div>
                `;
            }).join("");

        groupInfoMembersList.querySelectorAll("[data-remove-id]").forEach(btn => {
            btn.addEventListener("click", async () => {
                const ok = await showNiceConfirm("Remove this member from the group?", {
                    title: "Remove member",
                    icon: "fa-user-minus",
                    confirmText: "Remove"
                });
                if (ok) {
                    socket.emit("remove-group-member", { groupId: activeChat.id, memberId: btn.dataset.removeId });
                }
            });
        });

        groupInfoMembersList.querySelectorAll("[data-toggle-admin-id]").forEach(btn => {
            btn.addEventListener("click", () => {

                const memberId = btn.dataset.toggleAdminId;
                const memberIsAdmin = btn.dataset.isAdmin === "true";

                socket.emit(
                    memberIsAdmin ? "demote-group-admin" : "promote-group-admin",
                    { groupId: activeChat.id, memberId }
                );
            });
        });
    }

    if (groupInfoAddMembersBtn) groupInfoAddMembersBtn.hidden = !isAdmin;

    renderGroupMediaGallery();
}

function openGroupInfoModal() {

    if (!groupInfoModal || !activeChat || !activeChat.isGroup) return;

    renderGroupInfoModal();
    groupInfoModal.classList.remove("hidden");
}

if (closeGroupInfoModal_) closeGroupInfoModal_.addEventListener("click", closeGroupInfoModal);

// clicking the group's name/avatar in the chat header opens its
// members panel (add/remove members, leave) - mirrors how WhatsApp
// opens group info from the chat header
const chatUserHeaderEl = document.querySelector(".chat-user");
if (chatUserHeaderEl) {
    chatUserHeaderEl.addEventListener("click", (e) => {
        if (e.target.closest("#chatBackBtn")) return;
        if (activeChat && activeChat.isGroup) openGroupInfoModal();
    });
}

if (groupInfoLeaveBtn) {

    groupInfoLeaveBtn.addEventListener("click", async () => {

        if (!activeChat || !activeChat.isGroup) return;

        const ok = await showNiceConfirm(`Leave "${activeChat.name}"?`, {
            title: "Leave group",
            icon: "fa-right-from-bracket",
            confirmText: "Leave"
        });
        if (ok) {
            socket.emit("leave-group", { groupId: activeChat.id });
            closeGroupInfoModal();
        }
    });
}

if (groupInfoAddMembersBtn) {

    groupInfoAddMembersBtn.addEventListener("click", () => {

        if (!activeChat || !activeChat.isGroup) return;

        const alreadyIn = new Set(activeChat.memberIds);
        const people = candidateMembers().filter(p => !alreadyIn.has(p.id));

        if (!people.length) {
            showNiceAlert("No one else to add right now.", { title: "Add members", icon: "fa-user-plus" });
            return;
        }

        const selected = new Set();

        if (newGroupMembersList && newGroupModal && newGroupNameInput) {

            // reuse the New Group modal's picker UI for adding members
            // to an existing group too
            newGroupNameInput.value = activeChat.name;
            newGroupNameInput.disabled = true;

            newGroupMembersList.innerHTML =
                people.map(p => `
                    <label class="modal-picker-item">
                        <input type="checkbox" data-id="${p.id}">
                        ${escapeHtml(p.name)}
                    </label>
                `).join("");

            newGroupMembersList.querySelectorAll("input[type=checkbox]").forEach(box => {
                box.addEventListener("change", () => {
                    if (box.checked) selected.add(box.dataset.id);
                    else selected.delete(box.dataset.id);
                });
            });

            if (createGroupBtn) {

                createGroupBtn.textContent = "Add Members";

                createGroupBtn.onclick = () => {

                    if (!selected.size) {
                        showNiceAlert("Pick at least one person to add.", { title: "Add members", icon: "fa-user-plus" });
                        return;
                    }

                    socket.emit("add-group-members", { groupId: activeChat.id, memberIds: Array.from(selected) });

                    newGroupModal.classList.add("hidden");
                    newGroupNameInput.disabled = false;
                    createGroupBtn.textContent = "Create Group";
                };
            }

            newGroupModal.classList.remove("hidden");
        }
    });
}


// ============================================================
// FIND FRIEND - CLOSE
// ============================================================

function closeFindFriendPanel() {

    if (!findFriendPanel) return;


    findFriendPanel.classList.add(
        "hidden"
    );


    findFriendPanel.style.display =
        "none";

    findFriendPanel.style.visibility =
        "hidden";

    findFriendPanel.style.opacity =
        "0";

    findFriendPanel.style.pointerEvents =
        "none";


    if (friendSearchInput) {

        friendSearchInput.value =
            "";

    }


    if (allUsersList) {
        allUsersList.innerHTML =
            "";
    }
    directoryPeople = [];
}
// ============================================================
// FIND FRIEND - OPEN
// ============================================================

function openFindFriendPanel() {

    if (!findFriendPanel) return;


    findFriendPanel.classList.remove(
        "hidden"
    );


    findFriendPanel.style.display =
        "block";

    findFriendPanel.style.visibility =
        "visible";

    findFriendPanel.style.opacity =
        "1";

    findFriendPanel.style.pointerEvents =
        "auto";


    if (friendSearchInput) {

        friendSearchInput.value =
            "";

    }


    renderAllUsers();
    socket.emit("find-people", { query: "" });
}
// ============================================================
// FIND FRIEND BUTTON
// ============================================================

if (findFriendBtn) {

    findFriendBtn.addEventListener(
        "click",
        (e) => {

            e.preventDefault();
            e.stopPropagation();

            openFindFriendPanel();

        }
    );

}


// ============================================================
// BACK TO FRIENDS LIST (phone full-screen chat)
// ============================================================

if (chatBackBtn) {

    chatBackBtn.addEventListener(
        "click",
        () => {

            if (app) {

                app.classList.remove(
                    "chat-open"
                );

            }

            if (
                disappearingMenu &&
                !disappearingMenu.classList.contains(
                    "hidden"
                )
            ) {

                disappearingMenu.classList.add(
                    "hidden"
                );

                if (disappearingBtn) {

                    disappearingBtn.setAttribute(
                        "aria-expanded",
                        "false"
                    );

                }

            }

        }
    );

}


// ============================================================
// CLOSE FIND FRIEND X
// ============================================================

if (closeFindFriend) {

    closeFindFriend.addEventListener(
        "click",
        (e) => {

            e.preventDefault();
            e.stopPropagation();

            closeFindFriendPanel();

        }
    );

}


// ============================================================
// CLOSE FIND FRIEND OVERLAY
// ============================================================

if (findFriendOverlay) {

    findFriendOverlay.addEventListener(
        "click",
        (e) => {

            e.preventDefault();
            e.stopPropagation();

            closeFindFriendPanel();

        }
    );

}


// ============================================================
// DO NOT CLOSE WHEN CLICKING CARD
// ============================================================

if (findFriendCard) {

    findFriendCard.addEventListener(
        "click",
        (e) => {

            e.stopPropagation();

        }
    );

}


// ============================================================
// FIND FRIEND - ESC
// ============================================================

document.addEventListener(
    "keydown",
    (e) => {

        if (e.key !== "Escape") {
            return;
        }


        closeFindFriendPanel();


        if (
            accountPanel &&
            !accountPanel.classList.contains(
                "hidden"
            )
        ) {

            accountPanel.classList.add(
                "hidden"
            );

            accountPanel.setAttribute(
                "aria-hidden",
                "true"
            );

        }

    }
);


// ============================================================
// FIND FRIEND - ALL PEOPLE
// ============================================================

// People from ALL registered accounts (online or offline), fetched
// from the server so Find Friends is not limited to who is online.
let directoryPeople = [];
let directoryTimer = null;

function requestDirectory(searchText) {
    clearTimeout(directoryTimer);
    directoryTimer = setTimeout(() => {
        socket.emit("find-people", { query: String(searchText || "").trim() });
    }, 250);
}

socket.on("people-results", ({ people } = {}) => {
    directoryPeople = Array.isArray(people) ? people : [];
    if (
        findFriendPanel &&
        !findFriendPanel.classList.contains("hidden") &&
        findFriendPanel.style.display !== "none"
    ) {
        renderAllUsers(friendSearchInput ? friendSearchInput.value : "");
    }
});

function renderAllUsers(
    searchText = ""
) {
    if (!allUsersList) return;
    allUsersList.innerHTML =
        "";
    const search =
        searchText
            .trim()
            .toLowerCase();
    // online people first, then everyone else the server found
    const merged = new Map();
    Object.values(usersOnline).forEach(u => merged.set(u.id, { ...u, online: true }));
    directoryPeople.forEach(u => {
        if (me && u.id === me.id) return;
        if (!merged.has(u.id)) merged.set(u.id, { ...u, online: !!u.online });
    });
    const people =
        Array.from(merged.values())
        .filter(
            (user) => {

                if (!search) {
                    return true;
                }

                const digits = search.replace(/\D/g, "");

                return user.name
                    .toLowerCase()
                    .includes(search) ||
                    (digits.length > 0 &&
                        String(user.phone || "").replace(/\D/g, "").includes(digits));

            }
        );


    if (people.length === 0) {

        allUsersList.innerHTML = `

            <div class="empty-panel">

                No people found.

            </div>

        `;

        return;

    }


    people.forEach(
        (user) => {

            const relation =
                getFriendRelation(
                    user.id
                );


            const item =
                document.createElement(
                    "div"
                );

            item.className =
                "discover-user";


            item.innerHTML = `

                <div class="friend-avatar">

                    ${avatarMarkup(
                        user.name,
                        user.avatar
                    )}

                    ${user.online ? '<span class="friend-online-dot"></span>' : ""}
                </div>
                <div class="friend-details">
                    <strong class="friend-name">
                        ${escapeHtml(
                            user.name
                        )}
                    </strong>
                    <span class="friend-status ${user.online ? "online" : "offline"}">
                        ${user.online ? "Online" : "Offline"}${user.phone ? ` · ${escapeHtml(formatPhoneDisplay(user.phone))}` : ""}
                    </span>

                </div>


                <div class="discover-actions"></div>

            `;


            const actions =
                item.querySelector(
                    ".discover-actions"
                );


            // ------------------------------------------------
            // FRIEND
            // ------------------------------------------------

            if (
                relation === "friend"
            ) {

                const chatBtn =
                    document.createElement(
                        "button"
                    );

                chatBtn.className =
                    "add-friend-btn";

                chatBtn.textContent =
                    "Chat";


                chatBtn.addEventListener(
                    "click",
                    (e) => {

                        e.preventDefault();
                        e.stopPropagation();

                        openChat(
                            user.id,
                            user.name
                        );

                        closeFindFriendPanel();

                    }
                );


                actions.appendChild(
                    chatBtn
                );

            }


            // ------------------------------------------------
            // REQUEST SENT
            // ------------------------------------------------

            else if (
                relation === "pending"
            ) {

                const btn =
                    document.createElement(
                        "button"
                    );

                btn.className =
                    "add-friend-btn requested";

                btn.textContent =
                    "Requested";

                btn.disabled =
                    true;


                actions.appendChild(
                    btn
                );

            }


            // ------------------------------------------------
            // INCOMING REQUEST
            // ------------------------------------------------

            else if (
                relation === "incoming"
            ) {

                const btn =
                    document.createElement(
                        "button"
                    );

                btn.className =
                    "add-friend-btn";

                btn.textContent =
                    "Confirm";


                btn.addEventListener(
                    "click",
                    (e) => {

                        e.preventDefault();
                        e.stopPropagation();

                        respondToRequest(
                            user,
                            true
                        );


                        renderAllUsers(
                            friendSearchInput
                                ? friendSearchInput.value
                                : ""
                        );

                    }
                );


                actions.appendChild(
                    btn
                );

            }


            // ------------------------------------------------
            // NOT FRIEND
            // ------------------------------------------------

            else {

                const btn =
                    document.createElement(
                        "button"
                    );

                btn.className =
                    "add-friend-btn";

                btn.textContent =
                    "Add Friend";


                btn.addEventListener(
                    "click",
                    (e) => {

                        e.preventDefault();
                        e.stopPropagation();

                        handleFriendAction(
                            user
                        );


                        renderAllUsers(
                            friendSearchInput
                                ? friendSearchInput.value
                                : ""
                        );

                    }
                );


                actions.appendChild(
                    btn
                );

            }


            // ------------------------------------------------
            // CLICK FRIEND TO CHAT
            // ------------------------------------------------

            item.addEventListener(
                "click",
                () => {

                    if (
                        getFriendRelation(
                            user.id
                        ) === "friend"
                    ) {

                        openChat(
                            user.id,
                            user.name
                        );

                        closeFindFriendPanel();

                    }

                }
            );


            allUsersList.appendChild(
                item
            );

        }
    );

}


// ============================================================
// FIND FRIEND SEARCH
// ============================================================

if (friendSearchInput) {

    friendSearchInput.addEventListener(
        "input",
        () => {
            renderAllUsers(
                friendSearchInput.value
            );
            requestDirectory(
                friendSearchInput.value
            );
        }
    );

}


// ============================================================
// FRIEND REQUEST RECEIVED
// ============================================================

socket.on(
    "friend-request",
    (request) => {

        if (
            !request ||
            !request.fromId
        ) {
            return;
        }


        pendingReceived.set(
            request.fromId,
            {
                id: request.fromId,
                name:
                    request.fromName ||
                    "Unknown"
            }
        );


        updateCounts();


        if (
            accountPanel &&
            !accountPanel.classList.contains(
                "hidden"
            )
        ) {

            renderAccountPanel(
                "requests"
            );

        }


        showNiceAlert(
            `${request.fromName || "Someone"} sent you a friend request.`,
            { title: "Friend request", icon: "fa-user-plus" }
        );


        refreshPeopleList();

    }
);


// ============================================================
// FRIEND REQUEST ACCEPTED
// ============================================================

socket.on(
    "friend-request-accepted",
    ({ userId, name, avatar }) => {

        if (!userId) return;


        friendIds.add(
            userId
        );

        pendingSent.delete(
            userId
        );

        if (name) {

            cacheFriendProfile(
                { id: userId, name, avatar }
            );

        }


        saveFriendState();

        updateCounts();

        renderFriendsList();

        refreshPeopleList();

    }
);


// ============================================================
// FRIEND REQUEST DECLINED
// ============================================================

socket.on(
    "friend-request-declined",
    ({ userId }) => {

        if (!userId) return;


        pendingSent.delete(
            userId
        );


        saveFriendState();

        updateCounts();

        refreshPeopleList();

    }
);


// ============================================================
// FRIEND REMOVED
// ============================================================

socket.on(
    "friend-removed",
    ({ userId }) => {

        if (!userId) return;


        friendIds.delete(
            userId
        );

        delete friendProfiles[userId];
        saveFriendProfiles();


        saveFriendState();

        updateCounts();

        renderFriendsList();

        refreshPeopleList();

    }
);


// ============================================================
// SERVER FRIEND STATE
// ============================================================

socket.on(
    "friend-state",
    ({
        friends = [],
        sent = [],
        received = []
    }) => {

        friendIds.clear();


        friends.forEach(
            id =>
                friendIds.add(id)
        );


        pendingSent.clear();


        sent.forEach(
            id =>
                pendingSent.add(id)
        );


        pendingReceived.clear();


        received.forEach(
            r =>
                pendingReceived.set(
                    r.id,
                    r
                )
        );


        saveFriendState();

        updateCounts();

        renderFriendsList();

        refreshPeopleList();

        // friend list just arrived from the server - now we know whose
        // last message / number to ask for
        requestChatPreviews();

    }
);


// ============================================================
// FRIEND RELATION
// ============================================================

function getFriendRelation(
    id
) {

    if (
        friendIds.has(id)
    ) {

        return "friend";

    }


    if (
        pendingSent.has(id)
    ) {

        return "pending";

    }


    if (
        pendingReceived.has(id)
    ) {

        return "incoming";

    }


    return "none";

}


// ============================================================
// FRIEND ACTION
// ============================================================

function handleFriendAction(
    user
) {

    const relation =
        getFriendRelation(
            user.id
        );


    if (
        relation === "none"
    ) {

        pendingSent.add(
            user.id
        );


        saveFriendState();


        socket.emit(
            "friend-request",
            {
                toId: user.id,
                toName: user.name
            }
        );

    }


    else if (
        relation === "incoming"
    ) {

        socket.emit(
            "friend-request-response",
            {
                requestId: user.id,
                fromId: user.id,
                accept: true
            }
        );


        friendIds.add(
            user.id
        );

        pendingReceived.delete(
            user.id
        );


        saveFriendState();

    }


    refreshPeopleList();

    updateCounts();

}


// ============================================================
// SAVE FRIEND STATE
// ============================================================

function saveFriendState() {

    localStorage.setItem(
        "siteChatFriends",
        JSON.stringify(
            [...friendIds]
        )
    );


    localStorage.setItem(
        "siteChatPendingSent",
        JSON.stringify(
            [...pendingSent]
        )
    );

}


// ============================================================
// COUNTS
// ============================================================

function updateCounts() {

    if (friendsCount) {

        friendsCount.textContent =
            friendIds.size;

    }


    if (requestsCount) {

        requestsCount.textContent =
            pendingReceived.size;

        requestsCount.classList.toggle(
            "hidden",
            pendingReceived.size === 0
        );

    }


    if (accountRequestDot) {

        accountRequestDot.classList.toggle(
            "hidden",
            pendingReceived.size === 0
        );

    }


    if (onlineFriendsCount) {

        let count = 0;


        friendIds.forEach(
            id => {

                if (
                    usersOnline[id]
                ) {

                    count++;

                }

            }
        );


        onlineFriendsCount.textContent =
            count;

    }

}


// ============================================================
// REQUEST USER LIST
// ============================================================

function refreshPeopleList() {

    socket.emit(
        "request-user-list"
    );

}


// ============================================================
// PROFILE PICTURE
// ============================================================

if (avatarEditBadge && avatarInput) {

    avatarEditBadge.addEventListener(
        "click",
        (e) => {

            e.preventDefault();
            e.stopPropagation();

            avatarInput.click();

        }
    );

}


if (avatarInput) {

    avatarInput.addEventListener(
        "change",
        async () => {

            const file =
                avatarInput.files &&
                avatarInput.files[0];

            if (!file) return;

            if (!file.type.startsWith("image/")) {

                showNiceAlert(
                    "Please choose an image file for your profile picture.",
                    { title: "Profile picture", icon: "fa-image" }
                );

                avatarInput.value = "";
                return;

            }


            const formData =
                new FormData();

            formData.append(
                "file",
                file
            );


            try {

                const res =
                    await fetch(
                        "/upload",
                        {
                            method: "POST",
                            body: formData
                        }
                    );

                const data =
                    await res.json();

                if (!data || !data.url) {

                    showNiceAlert(
                        "Couldn't upload that image. Please try a different file.",
                        { title: "Upload failed", icon: "fa-image" }
                    );

                    return;

                }


                myAvatar =
                    data.url;

                localStorage.setItem(
                    "siteChatAvatar",
                    myAvatar
                );


                if (accountAvatarInner) {

                    accountAvatarInner.innerHTML =
                        avatarMarkup(
                            me ? me.name : "",
                            myAvatar
                        );

                }


                // let everyone currently online see the new picture
                // right away
                socket.emit(
                    "set-avatar",
                    myAvatar
                );

            } catch (err) {

                showNiceAlert(
                    "Couldn't upload that image. Please check your connection and try again.",
                    { title: "Upload failed", icon: "fa-image" }
                );

            }


            avatarInput.value =
                "";

        }
    );

}


// ============================================================
// ACCOUNT MENU
// ============================================================

if (accountBtn) {

    accountBtn.addEventListener(
        "click",
        (e) => {

            e.stopPropagation();


            if (!accountMenu) {
                return;
            }


            accountMenu.classList.toggle(
                "hidden"
            );


            accountBtn.setAttribute(
                "aria-expanded",
                String(
                    !accountMenu.classList.contains(
                        "hidden"
                    )
                )
            );

        }
    );

}


// ============================================================
// ACCOUNT MENU BUTTONS
// ============================================================

document
    .querySelectorAll(
        "[data-account-view]"
    )
    .forEach(
        btn => {

            btn.addEventListener(
                "click",
                () => {

                    if (accountMenu) {

                        accountMenu.classList.add(
                            "hidden"
                        );

                    }


                    renderAccountPanel(
                        btn.dataset.accountView
                    );

                }
            );

        }
    );


// ============================================================
// ACCOUNT PANEL CLOSE
// ============================================================

if (closeAccountPanel) {

    closeAccountPanel.addEventListener(
        "click",
        () => {

            if (!accountPanel) {
                return;
            }


            accountPanel.classList.add(
                "hidden"
            );


            accountPanel.setAttribute(
                "aria-hidden",
                "true"
            );

        }
    );

}


// ============================================================
// ACCOUNT PANEL
// ============================================================

function renderAccountPanel(
    view
) {

    if (!accountPanel) return;

    currentAccountView = view;

    accountPanel.classList.remove(
        "hidden"
    );


    accountPanel.setAttribute(
        "aria-hidden",
        "false"
    );


    const titles = {

        friends: [
            "Friends",
            "People who have confirmed your friendship request"
        ],

        requests: [
            "Friend requests",
            "Requests waiting for your confirmation"
        ],

        online: [
            "People online",
            "Everyone currently connected"
        ],

        settings: [
            "Chats & notifications",
            "Dark theme, message notification sound and call ringtone"
        ],

        starred: [
            "Starred messages",
            "Messages you've starred across all your chats"
        ],

        privacy: [
            "Privacy & security",
            "Control who can see your activity"
        ],

        "linked-devices": [
            "Linked devices",
            "Manage where you're logged in"
        ],

        account: [
            "Account",
            "Your account details and data"
        ],

        "two-step": [
            "Two-step verification",
            "Require a PIN alongside your phone number when signing in"
        ],

        fingerprint: [
            "Fingerprint lock",
            "Ask for your fingerprint when signing in"
        ],

        "change-number": [
            "Change number",
            "Move your account to a new phone number"
        ],

        "storage-data": [
            "Storage and data",
            "Manage the space this app uses on your device"
        ],

        help: [
            "Help",
            "Get help, and learn more about this app"
        ]

    };


    const title =
        titles[view] ||
        titles.friends;


    if (accountPanelTitle) {

        accountPanelTitle.textContent =
            title[0];

    }


    if (accountPanelSubtitle) {

        accountPanelSubtitle.textContent =
            title[1];

    }


    if (accountPanelBody) {

        accountPanelBody.innerHTML =
            "";

    }


    // --------------------------------------------------------
    // FRIENDS
    // --------------------------------------------------------

    if (
        view === "friends"
    ) {

        const friends =
            [...friendIds].map(
                id =>
                    usersOnline[id] ||
                    {
                        id,
                        name: "Friend"
                    }
            );


        if (
            !friends.length
        ) {

            return emptyPanel(
                "You have no friends yet. Add someone from People online."
            );

        }


        friends.forEach(
            u => {

                accountPanelBody.appendChild(
                    makePanelPerson(
                        u,
                        true
                    )
                );

            }
        );

    }


    // --------------------------------------------------------
    // REQUESTS
    // --------------------------------------------------------

    if (
        view === "requests"
    ) {

        const requests =
            [
                ...pendingReceived.values()
            ];


        if (
            !requests.length
        ) {

            return emptyPanel(
                "No pending friend requests."
            );

        }


        requests.forEach(
            u => {

                const row =
                    makePanelPerson(
                        u,
                        false
                    );


                row.querySelector(
                    ".panel-actions"
                ).innerHTML = `

                    <button
                        class="panel-action primary"
                        data-accept="${u.id}">
                        Confirm
                    </button>

                    <button
                        class="panel-action danger"
                        data-decline="${u.id}">
                        Decline
                    </button>

                `;


                row.querySelector(
                    "[data-accept]"
                ).addEventListener(
                    "click",
                    () =>
                        respondToRequest(
                            u,
                            true
                        )
                );


                row.querySelector(
                    "[data-decline]"
                ).addEventListener(
                    "click",
                    () =>
                        respondToRequest(
                            u,
                            false
                        )
                );


                accountPanelBody.appendChild(
                    row
                );

            }
        );

    }


    // --------------------------------------------------------
    // ONLINE
    // --------------------------------------------------------

    if (
        view === "online"
    ) {

        const online =
            Object.values(
                usersOnline
            );


        if (
            !online.length
        ) {

            return emptyPanel(
                "No other people are online right now."
            );

        }


        online.forEach(
            u => {

                accountPanelBody.appendChild(
                    makePanelPerson(
                        u,
                        false
                    )
                );

            }
        );

    }


    // --------------------------------------------------------
    // SETTINGS
    // --------------------------------------------------------

    if (
        view === "settings"
    ) {

        renderSettingsPanel();

    }


    // --------------------------------------------------------
    // STARRED MESSAGES
    // --------------------------------------------------------

    if (view === "starred") {
        renderStarredPanel();
    }


    // --------------------------------------------------------
    // PRIVACY & SECURITY
    // --------------------------------------------------------

    if (view === "privacy") {
        renderPrivacyPanel();
    }


    // --------------------------------------------------------
    // LINKED DEVICES
    // --------------------------------------------------------

    if (view === "linked-devices") {
        renderLinkedDevicesPanel();
    }


    // --------------------------------------------------------
    // ACCOUNT
    // --------------------------------------------------------

    if (view === "account") {
        renderAccountInfoPanel();
    }


    // --------------------------------------------------------
    // TWO-STEP VERIFICATION
    // --------------------------------------------------------

    if (view === "two-step") {
        renderTwoStepPanel();
    }


    // --------------------------------------------------------
    // FINGERPRINT LOCK
    // --------------------------------------------------------

    if (view === "fingerprint") {
        renderFingerprintPanel();
    }


    // --------------------------------------------------------
    // CHANGE NUMBER
    // --------------------------------------------------------

    if (view === "change-number") {
        renderChangeNumberPanel();
    }


    // --------------------------------------------------------
    // STORAGE AND DATA
    // --------------------------------------------------------

    if (view === "storage-data") {
        renderStorageDataPanel();
    }


    // --------------------------------------------------------
    // HELP
    // --------------------------------------------------------

    if (view === "help") {
        renderHelpPanel();
    }

}


// ============================================================
// STARRED MESSAGES PANEL
// ============================================================

function renderStarredPanel() {

    if (!accountPanelBody) return;

    accountPanelBody.innerHTML = `<div class="empty-panel">Loading starred messages…</div>`;

    socket.emit("get-starred-messages");
}

function renderStarredList(list) {

    if (!accountPanelBody || currentAccountView !== "starred") return;

    accountPanelBody.innerHTML = "";

    if (!list || !list.length) {
        return emptyPanel("No starred messages yet. Star a message from its options menu to find it here later.");
    }

    list.forEach((msg) => {

        const row = document.createElement("div");
        row.className = "panel-person starred-message-row";

        const who = msg.from && me && msg.from.id === me.id ? "You" : (msg.from ? msg.from.name : "");

        row.innerHTML = `
            <div class="panel-avatar">
                ${avatarMarkup(msg.from ? msg.from.name : "?", msg.from ? msg.from.avatar : null)}
            </div>
            <div class="panel-person-info">
                <div class="panel-person-name">${escapeHtml(who)}</div>
                <div class="panel-person-status">${escapeHtml(messagePreviewText(msg))}</div>
            </div>
            <div class="panel-actions">
                <button class="panel-action" data-jump>Jump to</button>
                <button class="panel-action danger" data-unstar>Unstar</button>
            </div>
        `;

        row.querySelector("[data-jump]").addEventListener("click", () => {
            openChat(msg.chatId, (usersOnline[msg.chatId] && usersOnline[msg.chatId].name) || msg.chatId);
            if (closeAccountPanel) closeAccountPanel.click();
            setTimeout(() => jumpToMessage(msg.id), 300);
        });

        row.querySelector("[data-unstar]").addEventListener("click", () => {
            socket.emit("star-message", { toId: msg.chatId, messageId: msg.id, starred: false });
            const found = findMessageInConversation(msg.chatId, msg.id);
            if (found) found.starred = false;
            renderStarredList(list.filter(m => m.id !== msg.id));
        });

        accountPanelBody.appendChild(row);
    });
}

socket.on("starred-messages", (list) => {
    renderStarredList(list);
});


// ============================================================
// PRIVACY & SECURITY PANEL
// ============================================================

function renderPrivacyPanel() {

    if (!accountPanelBody) return;

    accountPanelBody.innerHTML = `<div class="empty-panel">Loading…</div>`;

    socket.emit("get-privacy-settings");
    socket.emit("get-blocked-contacts");
}

function drawPrivacyPanel() {

    if (!accountPanelBody || currentAccountView !== "privacy") return;

    accountPanelBody.innerHTML = "";

    // ---- last seen ----
    const lastSeenBlock = document.createElement("div");
    lastSeenBlock.className = "settings-block";
    lastSeenBlock.innerHTML = `
        <h4 class="settings-heading">Last seen</h4>
        <p class="settings-hint">If you don't share your last seen, you won't see other people's either.</p>
    `;

    const lastSeenToggle = document.createElement("label");
    lastSeenToggle.className = "group-info-toggle-row";
    lastSeenToggle.innerHTML = `
        <span>
            <strong>Share my last seen</strong>
            <small>Let people you message see when you were last online</small>
        </span>
        <input type="checkbox" ${myPrivacySettings.lastSeen === "everyone" ? "checked" : ""}>
    `;

    lastSeenToggle.querySelector("input").addEventListener("change", (e) => {
        myPrivacySettings.lastSeen = e.target.checked ? "everyone" : "nobody";
        socket.emit("set-privacy-settings", myPrivacySettings);
    });

    lastSeenBlock.appendChild(lastSeenToggle);
    accountPanelBody.appendChild(lastSeenBlock);

    // ---- who can see when I'm online ----
    const onlineBlock = document.createElement("div");
    onlineBlock.className = "settings-block";
    onlineBlock.innerHTML = `
        <h4 class="settings-heading">Online</h4>
        <p class="settings-hint">Choose who can see when you're active, separately from last seen.</p>
    `;

    const onlineOptions = [
        { value: "same", label: "Same as last seen", hint: "Follows your last seen choice above" },
        { value: "everyone", label: "Everyone", hint: "Always show your online status, even if last seen is hidden" }
    ];

    onlineOptions.forEach(({ value, label, hint }) => {

        const row = document.createElement("label");
        row.className = "group-info-toggle-row";
        row.innerHTML = `
            <span>
                <strong>${label}</strong>
                <small>${hint}</small>
            </span>
            <input type="radio" name="onlineVisibility" value="${value}" ${myPrivacySettings.online === value ? "checked" : ""}>
        `;

        row.querySelector("input").addEventListener("change", (e) => {
            if (!e.target.checked) return;
            myPrivacySettings.online = value;
            socket.emit("set-privacy-settings", myPrivacySettings);
        });

        onlineBlock.appendChild(row);
    });

    accountPanelBody.appendChild(onlineBlock);

    // ---- read receipts ----
    const readReceiptsBlock = document.createElement("div");
    readReceiptsBlock.className = "settings-block";
    readReceiptsBlock.innerHTML = `<h4 class="settings-heading">Read receipts</h4>`;

    const readReceiptsToggle = document.createElement("label");
    readReceiptsToggle.className = "group-info-toggle-row";
    readReceiptsToggle.innerHTML = `
        <span>
            <strong>Send read receipts</strong>
            <small>If turned off, you won't be able to see read receipts from other people</small>
        </span>
        <input type="checkbox" ${myPrivacySettings.readReceipts ? "checked" : ""}>
    `;

    readReceiptsToggle.querySelector("input").addEventListener("change", (e) => {
        myPrivacySettings.readReceipts = e.target.checked;
        socket.emit("set-privacy-settings", myPrivacySettings);
    });

    readReceiptsBlock.appendChild(readReceiptsToggle);
    accountPanelBody.appendChild(readReceiptsBlock);

    // ---- blocked contacts ----
    const blockedBlock = document.createElement("div");
    blockedBlock.className = "settings-block";
    blockedBlock.innerHTML = `<h4 class="settings-heading">Blocked contacts</h4>`;
    accountPanelBody.appendChild(blockedBlock);

    if (!myBlockedContactIds.length) {

        const p = document.createElement("p");
        p.className = "settings-hint";
        p.textContent = "No blocked contacts.";
        blockedBlock.appendChild(p);

    } else {

        myBlockedContactIds.forEach((id) => {

            const u = usersOnline[id] || (friendProfiles && friendProfiles[id]) || { id, name: id };

            const row = document.createElement("div");
            row.className = "panel-person";
            row.innerHTML = `
                <div class="panel-avatar">${avatarMarkup(u.name, u.avatar)}</div>
                <div class="panel-person-info">
                    <div class="panel-person-name">${escapeHtml(u.name)}</div>
                </div>
                <div class="panel-actions">
                    <button class="panel-action" data-unblock="${id}">Unblock</button>
                </div>
            `;

            row.querySelector("[data-unblock]").addEventListener("click", () => {
                socket.emit("unblock-user", { userId: id });
            });

            blockedBlock.appendChild(row);
        });
    }
}

socket.on("privacy-settings", (prefs) => {
    myPrivacySettings = prefs || myPrivacySettings;
    drawPrivacyPanel();
});

socket.on("blocked-contacts", (ids) => {
    myBlockedContactIds = Array.isArray(ids) ? ids : [];
    drawPrivacyPanel();
});

// fetch once at startup so "share my last seen" is known before the
// panel is ever opened, and so the chat header can use it immediately
socket.on("joined", () => {
    socket.emit("get-privacy-settings");
});


// ============================================================
// LINKED DEVICES PANEL
// ============================================================

// this app has no real multi-device session architecture (one
// account = one live socket connection), so rather than fake a
// device list, this honestly shows the one session that's actually
// active right now
function renderLinkedDevicesPanel() {

    if (!accountPanelBody) return;

    accountPanelBody.innerHTML = "";

    const row = document.createElement("div");
    row.className = "panel-person";
    row.innerHTML = `
        <div class="panel-avatar"><i class="fa-solid fa-display"></i></div>
        <div class="panel-person-info">
            <div class="panel-person-name">This browser</div>
            <div class="panel-person-status online">Active now</div>
        </div>
    `;
    accountPanelBody.appendChild(row);

    const note = document.createElement("p");
    note.className = "settings-hint";
    note.style.padding = "0 4px";
    note.textContent = "You can sign in to this same account on other devices at the same time, and messages and calls reach all of them.";
    accountPanelBody.appendChild(note);

    // ---- link another device (QR code) ----
    const linkBlock = document.createElement("div");
    linkBlock.className = "settings-block";
    linkBlock.innerHTML = `<h4 class="settings-heading">Link a device</h4>`;

    const scanBtn = document.createElement("button");
    scanBtn.type = "button";
    scanBtn.className = "panel-action-full";
    scanBtn.innerHTML = `<i class="fa-solid fa-camera"></i> Scan to link a device`;
    scanBtn.addEventListener("click", () => {
        openDeviceLinkScanner("confirm-device-link", {
            title: "Scan the other device's QR code"
        });
    });
    linkBlock.appendChild(scanBtn);

    const genBtn = document.createElement("button");
    genBtn.type = "button";
    genBtn.className = "panel-action-full";
    genBtn.innerHTML = `<i class="fa-solid fa-qrcode"></i> Generate QR to link a device`;
    genBtn.addEventListener("click", () => {
        showDeviceLinkQr("generate-account-link-code", {
            title: "Scan this on the new device",
            hint: "Open Site Chat on the other device and scan this with its camera to sign it into this account."
        });
    });
    linkBlock.appendChild(genBtn);

    accountPanelBody.appendChild(linkBlock);
}


// ============================================================
// LINK A DEVICE (QR code) - shared modal logic
// ============================================================
// Two flows, one pair of modals:
//   - showDeviceLinkQr(): this device asks the server for a code
//     and displays it as a QR. Used both by the join screen
//     ("request-device-link-code") and by Linked devices >
//     "Generate QR to link a device" ("generate-account-link-code").
//   - openDeviceLinkScanner(): this device opens its camera, reads
//     a QR shown on another device, and submits the code. Used both
//     by the join screen ("redeem-device-link-code") and by Linked
//     devices > "Scan to link a device" ("confirm-device-link").
// Either way, whichever device was signed out ends up approved to
// join without its PIN - see "device-link-approved" below.
// ============================================================

const deviceLinkQrModal = document.getElementById("deviceLinkQrModal");
const deviceLinkQrBackdrop = document.getElementById("deviceLinkQrBackdrop");
const deviceLinkQrTitle = document.getElementById("deviceLinkQrTitle");
const deviceLinkQrHint = document.getElementById("deviceLinkQrHint");
const deviceLinkQrBox = document.getElementById("deviceLinkQrBox");
const deviceLinkQrStatus = document.getElementById("deviceLinkQrStatus");
const closeDeviceLinkQrModal = document.getElementById("closeDeviceLinkQrModal");

const deviceLinkScanModal = document.getElementById("deviceLinkScanModal");
const deviceLinkScanBackdrop = document.getElementById("deviceLinkScanBackdrop");
const deviceLinkScanTitle = document.getElementById("deviceLinkScanTitle");
const deviceLinkScanStatus = document.getElementById("deviceLinkScanStatus");
const closeDeviceLinkScanModal = document.getElementById("closeDeviceLinkScanModal");

let deviceLinkQrExpireTimer = null;
let deviceLinkScanner = null;   // the Html5Qrcode instance currently running
let deviceLinkScanBusy = false; // true once a scanned code has been submitted, to ignore further frames

function showDeviceLinkQr(requestEvent, { title, hint }) {

    if (!deviceLinkQrModal) return;

    if (deviceLinkQrTitle) deviceLinkQrTitle.textContent = title;
    if (deviceLinkQrHint) deviceLinkQrHint.textContent = hint;
    if (deviceLinkQrBox) deviceLinkQrBox.innerHTML = "";

    if (deviceLinkQrStatus) {
        deviceLinkQrStatus.textContent = "Generating code…";
        deviceLinkQrStatus.classList.remove("error");
    }

    deviceLinkQrModal.classList.remove("hidden");
    deviceLinkQrModal.dataset.requestEvent = requestEvent;

    socket.emit(requestEvent);
}

function hideDeviceLinkQrModal() {
    if (deviceLinkQrModal) deviceLinkQrModal.classList.add("hidden");
    clearTimeout(deviceLinkQrExpireTimer);
    if (deviceLinkQrBox) deviceLinkQrBox.innerHTML = "";
}

if (closeDeviceLinkQrModal) closeDeviceLinkQrModal.addEventListener("click", hideDeviceLinkQrModal);
if (deviceLinkQrBackdrop) deviceLinkQrBackdrop.addEventListener("click", hideDeviceLinkQrModal);

socket.on("device-link-code", ({ code, expiresInMs } = {}) => {

    if (!deviceLinkQrModal || deviceLinkQrModal.classList.contains("hidden") || !code) return;
    if (!deviceLinkQrBox) return;

    deviceLinkQrBox.innerHTML = "";

    const qrText = `${PUBLIC_SITE_URL}/?linkdevice=${encodeURIComponent(code)}`;

    if (window.QRCode) {
        new QRCode(deviceLinkQrBox, {
            text: qrText,
            width: 200,
            height: 200,
            correctLevel: QRCode.CorrectLevel.M
        });
    } else {
        deviceLinkQrBox.textContent = code;
    }

    if (deviceLinkQrStatus) deviceLinkQrStatus.textContent = "Waiting for it to be scanned…";

    clearTimeout(deviceLinkQrExpireTimer);
    if (expiresInMs) {
        deviceLinkQrExpireTimer = setTimeout(() => {
            if (deviceLinkQrStatus) {
                deviceLinkQrStatus.textContent = "This code expired.";
                deviceLinkQrStatus.classList.add("error");
            }
        }, expiresInMs);
    }
});

socket.on("device-link-code-expired", () => {
    if (!deviceLinkQrModal || deviceLinkQrModal.classList.contains("hidden") || !deviceLinkQrStatus) return;
    deviceLinkQrStatus.textContent = "This code expired.";
    deviceLinkQrStatus.classList.add("error");
});

// only fires for a code generated via "Generate QR to link a device" -
// the device that showed the QR gets told once someone else scans it
socket.on("device-link-code-redeemed", () => {
    if (!deviceLinkQrModal || deviceLinkQrModal.classList.contains("hidden")) return;
    clearTimeout(deviceLinkQrExpireTimer);
    if (deviceLinkQrStatus) deviceLinkQrStatus.textContent = "Linked! That device is signing in now.";
    setTimeout(hideDeviceLinkQrModal, 1500);
});

function stopDeviceLinkScanner() {
    if (deviceLinkScanner) {
        const scanner = deviceLinkScanner;
        deviceLinkScanner = null;
        scanner.stop().then(() => scanner.clear()).catch(() => {});
    }
}

function hideDeviceLinkScanModal() {
    if (deviceLinkScanModal) deviceLinkScanModal.classList.add("hidden");
    stopDeviceLinkScanner();
    deviceLinkScanBusy = false;
}

if (closeDeviceLinkScanModal) closeDeviceLinkScanModal.addEventListener("click", hideDeviceLinkScanModal);
if (deviceLinkScanBackdrop) deviceLinkScanBackdrop.addEventListener("click", hideDeviceLinkScanModal);

// Accepts either a full link (https://.../?linkdevice=CODE) or a bare
// code, since some QR scanner apps only surface the raw text.
function extractDeviceLinkCode(text) {

    if (!text) return null;

    try {
        const url = new URL(text);
        const fromQuery = url.searchParams.get("linkdevice");
        if (fromQuery) return fromQuery.trim().toUpperCase();
    } catch (error) {
        // not a URL - fall through and try it as a bare code
    }

    const trimmed = text.trim();
    return /^[A-Z0-9]{6,12}$/i.test(trimmed) ? trimmed.toUpperCase() : null;
}

// Shared by the live camera scan and the "scan from a photo" fallback
function handleDeviceLinkDecoded(decodedText, confirmEvent) {

    if (deviceLinkScanBusy) return;

    const code = extractDeviceLinkCode(decodedText);

    if (!code) {
        if (deviceLinkScanStatus) {
            deviceLinkScanStatus.textContent = "That isn't a Site Chat link code.";
            deviceLinkScanStatus.classList.add("error");
        }
        return;
    }

    deviceLinkScanBusy = true;

    if (deviceLinkScanStatus) {
        deviceLinkScanStatus.textContent = "Linking\u2026";
        deviceLinkScanStatus.classList.remove("error");
    }

    socket.emit(confirmEvent, { code });
}

// html5-qrcode normally comes from cdnjs (see nodi.html). If that file
// was blocked or failed to load, try a second host before giving up.
function ensureQrScannerLibrary() {
    if (window.Html5Qrcode) return Promise.resolve(true);
    return new Promise((resolve) => {
        const script = document.createElement("script");
        script.src = "https://cdn.jsdelivr.net/npm/html5-qrcode@2.3.8/html5-qrcode.min.js";
        script.onload = () => resolve(Boolean(window.Html5Qrcode));
        script.onerror = () => resolve(false);
        document.head.appendChild(script);
    });
}

// Turns a camera error into something the person can act on.
function describeCameraError(err) {
    const name = err && err.name ? err.name : "";
    const text = String((err && err.message) || err || "");
    if (name === "NotAllowedError" || name === "PermissionDeniedError" || /permission|denied/i.test(text)) {
        return "Camera permission is blocked. Tap the lock icon next to the web address, set Camera to Allow, then reopen this. Or use \"Scan from a photo\" below.";
    }
    if (name === "NotFoundError" || name === "OverconstrainedError" || /no camera|not found/i.test(text)) {
        return "No camera was found on this device. Use \"Scan from a photo\" below.";
    }
    if (name === "NotReadableError" || /could not start video source|in use/i.test(text)) {
        return "The camera is being used by another app. Close it and try again, or use \"Scan from a photo\" below.";
    }
    return "Couldn't start the camera. Use \"Scan from a photo\" below instead.";
}

async function openDeviceLinkScanner(confirmEvent, { title }) {
    if (!deviceLinkScanModal) return;
    const setStatus = (message, isError) => {
        if (!deviceLinkScanStatus) return;
        deviceLinkScanStatus.textContent = message;
        deviceLinkScanStatus.classList.toggle("error", Boolean(isError));
    };
    // a leftover scanner from an earlier open would fight the new one
    stopDeviceLinkScanner();
    if (deviceLinkScanTitle) deviceLinkScanTitle.textContent = title;
    setStatus("Starting camera\u2026", false);
    deviceLinkScanModal.classList.remove("hidden");
    deviceLinkScanBusy = false;
    deviceLinkScanConfirmEvent = confirmEvent;
    // 1) the scanner library
    if (!(await ensureQrScannerLibrary())) {
        setStatus("The scanner couldn't load. Check your connection and reload the page, or use \"Scan from a photo\".", true);
        return;
    }
    // 2) the camera needs a secure page (https) and a real browser
    if (window.isSecureContext === false || !mediaDevicesAvailable()) {
        setStatus("This page can't use the camera here. Open the site in Chrome or Safari over https, or use \"Scan from a photo\" below.", true);
        return;
    }
    if (/FBAN|FBAV|Instagram|WhatsApp|TikTok|Line\/|MicroMessenger/i.test(navigator.userAgent)) {
        setStatus("This in-app browser blocks the camera. Open the site in Chrome or Safari, or use \"Scan from a photo\" below.", true);
        return;
    }
    // let the modal lay out first - the scanner needs a visible box
    await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 150)));
    // the modal may have been closed in the meantime
    if (deviceLinkScanModal.classList.contains("hidden")) return;
    // 3) start the live scan straight away. The browser shows its own
    // camera prompt; opening and closing a test stream first made some
    // phones refuse the real start ("camera in use").
    const onDecoded = (decodedText) => handleDeviceLinkDecoded(decodedText, confirmEvent);
    const ignore = () => {}; // fires on every frame with nothing found
    const boxSize = Math.max(160, Math.min(240, Math.floor(
        (deviceLinkScanModal.querySelector(".device-link-scan-reader") || deviceLinkScanModal).clientWidth * 0.7
    ) || 220));
    const config = { fps: 10, qrbox: { width: boxSize, height: boxSize } };
    const attempts = [
        { facingMode: { ideal: "environment" } },
        { facingMode: "user" }
    ];
    let lastError = null;
    let started = false;
    for (let round = 0; round < 2 && !started; round++) {
        for (const cameraConfig of attempts) {
            if (deviceLinkScanModal.classList.contains("hidden")) return;
            const scanner = new Html5Qrcode("deviceLinkScanReader");
            deviceLinkScanner = scanner;
            try {
                await scanner.start(cameraConfig, config, onDecoded, ignore);
                started = true;
                break;
            } catch (err) {
                lastError = err;
                try { scanner.clear(); } catch (e) {}
                deviceLinkScanner = null;
                // a blocked permission won't change by retrying
                if (err && (err.name === "NotAllowedError" || /permission|denied/i.test(String(err.message || err)))) {
                    round = 2;
                    break;
                }
            }
        }
        // some phones need a moment to release the camera
        if (!started && round < 1) await new Promise(resolve => setTimeout(resolve, 500));
    }
    // last resort: pick a camera by id (prefer the back one)
    if (!started && !(lastError && lastError.name === "NotAllowedError")) {
        try {
            const cameras = await Html5Qrcode.getCameras();
            if (cameras && cameras.length) {
                const back = cameras.find(c => /back|rear|environment/i.test(c.label || "")) || cameras[cameras.length - 1];
                const scanner = new Html5Qrcode("deviceLinkScanReader");
                deviceLinkScanner = scanner;
                await scanner.start(back.id, config, onDecoded, ignore);
                started = true;
            }
        } catch (err) {
            lastError = err;
            deviceLinkScanner = null;
        }
    }
    if (!started) {
        console.warn("QR scanner camera error:", lastError);
        setStatus(describeCameraError(lastError), true);
        return;
    }
    setStatus("Point your camera at the QR code.", false);
}
let deviceLinkScanConfirmEvent = null;

// ============================================================
// PHONE FIX: QR SCANNER (added - the functions above stay in
// place; these take over because they are assigned after them)
// ============================================================

// The browser remembers a "Block" for the camera/microphone and never
// asks again; a website cannot undo it, only the person can in the
// phone's site settings - so show exactly how.
let mediaHelpShownOnce = false;
function showMediaBlockedHelp(what, force) {
    if (!force && mediaHelpShownOnce) return;
    mediaHelpShownOnce = true;
    const isApple = /iPhone|iPad|iPod/i.test(navigator.userAgent);
    const steps = isApple
        ? "On iPhone: tap the aA icon in Safari's address bar > Website Settings > set Camera and Microphone to Allow, then reload this page. If you added the site to your Home Screen: Settings > Safari > Camera and Microphone > Allow."
        : "On Android: tap the lock icon beside the web address > Permissions > set Camera and Microphone to Allow, then reload this page. Still blocked? Open Settings > Apps > Chrome > Permissions > Camera and Microphone > Allow. If you use the installed app: press and hold its icon > App info > Permissions.";
    showNiceAlert(steps, { title: `${what} is blocked`, icon: "fa-camera" });
}

async function cameraIsBlocked() {
    try {
        if (!navigator.permissions || !navigator.permissions.query) return false;
        const result = await navigator.permissions.query({ name: "camera" });
        return result.state === "denied";
    } catch (e) {
        return false;
    }
}

// Adds the technical reason (e.g. NotAllowedError) so a failure on a
// phone can be reported exactly.
const describeCameraErrorBase = describeCameraError;
describeCameraError = function (err) {
    const reason = err && err.name ? ` [${err.name}]` : "";
    return describeCameraErrorBase(err) + reason;
};

openDeviceLinkScanner = async function (confirmEvent, { title }) {
    if (!deviceLinkScanModal) return;
    const setStatus = (message, isError) => {
        if (!deviceLinkScanStatus) return;
        deviceLinkScanStatus.textContent = message;
        deviceLinkScanStatus.classList.toggle("error", Boolean(isError));
    };
    stopDeviceLinkScanner();
    if (deviceLinkScanTitle) deviceLinkScanTitle.textContent = title;
    setStatus("Starting camera\u2026", false);
    deviceLinkScanModal.classList.remove("hidden");
    deviceLinkScanBusy = false;
    deviceLinkScanConfirmEvent = confirmEvent;

    if (!(await ensureQrScannerLibrary())) {
        setStatus("The scanner couldn't load. Check your connection and reload the page, or use \"Scan from a photo\".", true);
        return;
    }
    if (window.isSecureContext === false || !mediaDevicesAvailable()) {
        setStatus("This page can't use the camera here. Open the site in Chrome or Safari over https, or use \"Scan from a photo\" below.", true);
        return;
    }
    if (/FBAN|FBAV|Instagram|WhatsApp|TikTok|MicroMessenger/i.test(navigator.userAgent)) {
        setStatus("This in-app browser blocks the camera. Open the site in Chrome or Safari, or use \"Scan from a photo\" below.", true);
        return;
    }
    if (await cameraIsBlocked()) {
        setStatus("Camera is blocked for this site. Allow it in your browser settings, or use \"Scan from a photo\" below.", true);
        showMediaBlockedHelp("Camera", true);
        return;
    }
    // let the modal lay out first - the scanner needs a visible box
    await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 150)));
    if (deviceLinkScanModal.classList.contains("hidden")) return;

    const onDecoded = (decodedText) => handleDeviceLinkDecoded(decodedText, confirmEvent);
    const ignore = () => {}; // fires on every frame with nothing found
    const reader = deviceLinkScanModal.querySelector(".device-link-scan-reader");
    const boxSize = Math.max(150, Math.min(240, Math.floor(((reader && reader.clientWidth) || 280) * 0.7)));
    const config = { fps: 10, qrbox: { width: boxSize, height: boxSize } };

    const isPermissionError = (err) =>
        !!err && (err.name === "NotAllowedError" || err.name === "PermissionDeniedError" ||
            /permission|denied/i.test(String(err.message || err)));

    let lastError = null;
    let started = false;
    const tryStart = async (cameraConfig) => {
        if (started || deviceLinkScanModal.classList.contains("hidden")) return;
        const scanner = new Html5Qrcode("deviceLinkScanReader");
        deviceLinkScanner = scanner;
        try {
            await scanner.start(cameraConfig, config, onDecoded, ignore);
            started = true;
        } catch (err) {
            lastError = err;
            try { scanner.clear(); } catch (e) {}
            deviceLinkScanner = null;
        }
    };

    // 1) rear camera by name (the form every phone browser accepts),
    //    then the front camera
    await tryStart({ facingMode: "environment" });
    if (!started && !isPermissionError(lastError)) await tryStart({ facingMode: "user" });
    // 2) some phones need a moment to release the camera - retry once
    if (!started && !isPermissionError(lastError)) {
        await new Promise(resolve => setTimeout(resolve, 600));
        await tryStart({ facingMode: "environment" });
    }
    // 3) ask the library for the real camera list (this also triggers
    //    the permission prompt) and open the back camera by its id
    if (!started && !isPermissionError(lastError)) {
        try {
            const cameras = await Html5Qrcode.getCameras();
            if (cameras && cameras.length) {
                const ordered = cameras.slice().sort((a, b) =>
                    (/back|rear|environment/i.test(b.label || "") ? 1 : 0) -
                    (/back|rear|environment/i.test(a.label || "") ? 1 : 0));
                for (const camera of ordered) {
                    await tryStart(camera.id);
                    if (started) break;
                }
            }
        } catch (err) {
            lastError = err;
        }
    }
    if (!started) {
        console.warn("QR scanner camera error:", lastError);
        setStatus(describeCameraError(lastError), true);
        if (isPermissionError(lastError)) showMediaBlockedHelp("Camera", true);
        return;
    }
    setStatus("Point your camera at the QR code.", false);
};

// Fallback that needs no live camera permission at all: on a phone the
// file picker opens the phone's own camera app, and the photo of the
// QR gets decoded here.
const deviceLinkScanPhotoBtn = document.getElementById("deviceLinkScanPhotoBtn");
const deviceLinkScanPhotoInput = document.getElementById("deviceLinkScanPhotoInput");

if (deviceLinkScanPhotoBtn && deviceLinkScanPhotoInput) {

    deviceLinkScanPhotoBtn.addEventListener("click", () => deviceLinkScanPhotoInput.click());

    deviceLinkScanPhotoInput.addEventListener("change", async () => {

        const file = deviceLinkScanPhotoInput.files && deviceLinkScanPhotoInput.files[0];
        deviceLinkScanPhotoInput.value = "";

        if (!file || !window.Html5Qrcode || !deviceLinkScanConfirmEvent) return;

        // a live scan and a file scan can't run at once
        if (deviceLinkScanner) {
            try { await deviceLinkScanner.stop(); } catch (e) {}
            try { deviceLinkScanner.clear(); } catch (e) {}
            deviceLinkScanner = null;
        }

        if (deviceLinkScanStatus) {
            deviceLinkScanStatus.textContent = "Reading photo\u2026";
            deviceLinkScanStatus.classList.remove("error");
        }

        try {

            const reader = new Html5Qrcode("deviceLinkScanReader");
            const text = await reader.scanFile(file, false);
            try { reader.clear(); } catch (e) {}

            handleDeviceLinkDecoded(text, deviceLinkScanConfirmEvent);

        } catch (err) {

            if (deviceLinkScanStatus) {
                deviceLinkScanStatus.textContent =
                    "Couldn't find a QR code in that photo. Try again, closer and in good light.";
                deviceLinkScanStatus.classList.add("error");
            }

        }

    });

}

// only fires on the device that scanned (Linked devices > "Scan to
// link a device")
socket.on("device-link-confirmed", ({ name } = {}) => {
    if (!deviceLinkScanModal || deviceLinkScanModal.classList.contains("hidden")) return;
    if (deviceLinkScanStatus) {
        deviceLinkScanStatus.textContent = name ? `Linked ${name}'s device!` : "Device linked!";
    }
    setTimeout(hideDeviceLinkScanModal, 1500);
});

socket.on("device-link-error", ({ message } = {}) => {

    if (deviceLinkScanModal && !deviceLinkScanModal.classList.contains("hidden")) {
        deviceLinkScanBusy = false;
        if (deviceLinkScanStatus) {
            deviceLinkScanStatus.textContent = message || "That code didn't work.";
            deviceLinkScanStatus.classList.add("error");
        }
    }

    if (deviceLinkQrModal && !deviceLinkQrModal.classList.contains("hidden") && deviceLinkQrStatus) {
        deviceLinkQrStatus.textContent = message || "Something went wrong.";
        deviceLinkQrStatus.classList.add("error");
    }
});

// the signed-out device (join screen), whichever way it got approved,
// signs in exactly like a normal manual join - this also saves
// name/phone to localStorage so future visits auto sign in
socket.on("device-link-approved", ({ phone, name } = {}) => {

    if (me) return; // already signed in - ignore

    hideDeviceLinkQrModal();
    hideDeviceLinkScanModal();

    if (nameInput) nameInput.value = name || "";
    if (phoneInput) phoneInput.value = phone || "";

    if (joinFormFields) joinFormFields.classList.add("hidden");

    if (autoSigninState) {
        autoSigninState.classList.remove("hidden");
        if (autoSigninText) {
            autoSigninText.textContent = `Linked! Signing you in as ${name || "your account"}…`;
        }
    }

    join();
});

// ---- join screen entry points ----

const joinShowQrBtn = document.getElementById("joinShowQrBtn");
const joinScanQrBtn = document.getElementById("joinScanQrBtn");

if (joinShowQrBtn) {
    joinShowQrBtn.addEventListener("click", () => {
        showDeviceLinkQr("request-device-link-code", {
            title: "Link with a signed-in device",
            hint: "On a device you're already signed into, go to Settings > Linked devices > \"Scan to link a device\" and scan this."
        });
    });
}

if (joinScanQrBtn) {
    joinScanQrBtn.addEventListener("click", () => {
        openDeviceLinkScanner("redeem-device-link-code", {
            title: "Scan a QR code to sign in"
        });
    });
}


// ============================================================
// ACCOUNT PANEL (WhatsApp Settings > Account)
// ============================================================

function renderAccountInfoPanel() {

    if (!accountPanelBody) return;

    accountPanelBody.innerHTML = "";

    const infoRow = document.createElement("div");
    infoRow.className = "panel-person";
    infoRow.innerHTML = `
        <div class="panel-avatar">${avatarMarkup(me ? me.name : "?", me ? me.avatar : null)}</div>
        <div class="panel-person-info">
            <div class="panel-person-name">${escapeHtml(me ? me.name : "")}</div>
            <div class="panel-person-status">${escapeHtml(myAccountPhone || "")}</div>
        </div>
    `;
    accountPanelBody.appendChild(infoRow);

    const block = document.createElement("div");
    block.className = "settings-block";
    block.innerHTML = `<h4 class="settings-heading">Account</h4>`;

    const requestInfoBtn = document.createElement("button");
    requestInfoBtn.type = "button";
    requestInfoBtn.className = "panel-action-full";
    requestInfoBtn.innerHTML = `<i class="fa-solid fa-file-export"></i> Request account info`;
    requestInfoBtn.addEventListener("click", () => {
        requestInfoBtn.disabled = true;
        socket.emit("request-account-info");
    });
    block.appendChild(requestInfoBtn);

    const twoStepBtn = document.createElement("button");
    twoStepBtn.type = "button";
    twoStepBtn.className = "panel-action-full";
    twoStepBtn.innerHTML = `<i class="fa-solid fa-lock"></i> Two-step verification`;
    twoStepBtn.addEventListener("click", () => {
        renderAccountPanel("two-step");
    });
    block.appendChild(twoStepBtn);

    const fingerprintBtn = document.createElement("button");
    fingerprintBtn.type = "button";
    fingerprintBtn.className = "panel-action-full";
    fingerprintBtn.innerHTML = `<i class="fa-solid fa-fingerprint"></i> Fingerprint lock`;
    fingerprintBtn.addEventListener("click", () => {
        renderAccountPanel("fingerprint");
    });
    block.appendChild(fingerprintBtn);

    const changeNumberBtn = document.createElement("button");
    changeNumberBtn.type = "button";
    changeNumberBtn.className = "panel-action-full";
    changeNumberBtn.innerHTML = `<i class="fa-solid fa-mobile-screen-button"></i> Change number`;
    changeNumberBtn.addEventListener("click", () => {
        renderAccountPanel("change-number");
    });
    block.appendChild(changeNumberBtn);

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "panel-action-full danger";
    deleteBtn.innerHTML = `<i class="fa-solid fa-trash-can"></i> Delete my account`;
    deleteBtn.addEventListener("click", () => {
        const existing = document.getElementById("deleteAccountBtn");
        if (existing) existing.click();
    });
    block.appendChild(deleteBtn);

    accountPanelBody.appendChild(block);
}

socket.on("account-info-export", (info) => {

    const requestInfoBtn = accountPanelBody
        ? accountPanelBody.querySelector(".panel-action-full")
        : null;
    if (requestInfoBtn) requestInfoBtn.disabled = false;

    const blob = new Blob(
        [JSON.stringify(info, null, 2)],
        { type: "application/json" }
    );
    const url = URL.createObjectURL(blob);

    const link = document.createElement("a");
    link.href = url;
    link.download = "site-chat-account-info.json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
});

socket.on("account-info-error", ({ message } = {}) => {
    const requestInfoBtn = accountPanelBody
        ? accountPanelBody.querySelector(".panel-action-full")
        : null;
    if (requestInfoBtn) requestInfoBtn.disabled = false;

    showNiceAlert(
        message || "Couldn't fetch your account info.",
        { title: "Request account info", icon: "fa-file-export" }
    );
});


// ============================================================
// FINGERPRINT LOCK PANEL (Settings > Account > Fingerprint lock)
//
// Turning it on registers this device's fingerprint sensor with
// the account. From then on, signing in asks for it (after the
// PIN, if there is one). Turning it off has to be confirmed with
// a fingerprint from a device that was set up.
// ============================================================

let fingerprintEnabled = false;
let fingerprintPanelBusy = false;

function renderFingerprintPanel() {

    if (!accountPanelBody) return;

    accountPanelBody.innerHTML = `<div class="empty-panel">Loading…</div>`;

    fingerprintPanelBusy = false;

    socket.emit("get-fingerprint-status");
}

socket.on("fingerprint-status", ({ enabled, justChanged } = {}) => {

    fingerprintEnabled = !!enabled;
    fingerprintPanelBusy = false;

    if (currentAccountView !== "fingerprint") return;

    drawFingerprintPanel(
        null,
        justChanged
            ? (fingerprintEnabled
                ? "Fingerprint lock is on."
                : "Fingerprint lock is off.")
            : null
    );
});

socket.on("fingerprint-error", ({ message } = {}) => {

    fingerprintPanelBusy = false;

    if (currentAccountView !== "fingerprint") return;

    drawFingerprintPanel(message || "Something went wrong. Please try again.");
});

function drawFingerprintPanel(errorMessage, infoMessage) {

    if (!accountPanelBody) return;

    accountPanelBody.innerHTML = "";

    const status = document.createElement("div");
    status.className = "two-step-status-row" + (fingerprintEnabled ? " on" : "");
    status.innerHTML = `
        <i class="fa-solid fa-fingerprint"></i>
        <span>
            <strong>${fingerprintEnabled ? "Fingerprint lock is on" : "Fingerprint lock is off"}</strong>
            <small>${fingerprintEnabled
                ? "You'll be asked for your fingerprint whenever you sign in."
                : "Ask for your fingerprint whenever someone signs into your account."}</small>
        </span>
    `;
    accountPanelBody.appendChild(status);

    const messageText = errorMessage || infoMessage;

    if (messageText) {
        const msg = document.createElement("p");
        msg.className = "panel-inline-msg";
        msg.textContent = messageText;
        accountPanelBody.appendChild(msg);
    }

    if (!webAuthnAvailable()) {

        const unsupported = document.createElement("p");
        unsupported.className = "settings-hint";
        unsupported.style.padding = "12px 4px 0";
        unsupported.textContent =
            "This browser doesn't support fingerprint sign-in. Try an up-to-date Chrome, Safari or Edge, over https.";
        accountPanelBody.appendChild(unsupported);

        return;
    }

    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "panel-action-full";
    addBtn.disabled = fingerprintPanelBusy;
    addBtn.innerHTML = fingerprintEnabled
        ? `<i class="fa-solid fa-plus"></i> Add this device`
        : `<i class="fa-solid fa-fingerprint"></i> Turn on`;
    addBtn.addEventListener("click", startFingerprintRegistration);
    accountPanelBody.appendChild(addBtn);

    if (fingerprintEnabled) {

        const offBtn = document.createElement("button");
        offBtn.type = "button";
        offBtn.className = "panel-action-full danger";
        offBtn.disabled = fingerprintPanelBusy;
        offBtn.innerHTML = `<i class="fa-solid fa-lock-open"></i> Turn off`;
        offBtn.addEventListener("click", startFingerprintDisable);
        accountPanelBody.appendChild(offBtn);
    }

    const note = document.createElement("p");
    note.className = "settings-hint";
    note.style.padding = "12px 4px 0";
    note.textContent = fingerprintEnabled
        ? "It only works on devices you've set up. To use another device, sign in there with a QR code from this one, then tap \"Add this device\"."
        : "Your device checks your fingerprint with its own sensor - your fingerprint is never sent to us. It only works on the device you set it up on, so if you use other devices, add each one after signing in.";
    accountPanelBody.appendChild(note);
}

async function startFingerprintRegistration() {

    if (fingerprintPanelBusy) return;

    let available = false;

    try {
        available =
            webAuthnAvailable() &&
            await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
    } catch (err) {
        available = false;
    }

    if (!available) {
        drawFingerprintPanel(
            "This device has no fingerprint sensor or screen lock set up, so it can't be used for this."
        );
        return;
    }

    fingerprintPanelBusy = true;
    drawFingerprintPanel(null, "Waiting for your fingerprint…");

    socket.emit("fingerprint-register-begin");
}

socket.on("fingerprint-register-options", async (o = {}) => {

    try {

        const credential =
            await navigator.credentials.create({
                publicKey: {
                    challenge: fpB64urlToBuf(o.challenge),
                    rp: { id: o.rpId, name: o.rpName },
                    user: {
                        id: fpB64urlToBuf(o.userId),
                        name: o.userName,
                        displayName: o.displayName
                    },
                    pubKeyCredParams: [
                        { type: "public-key", alg: -7 },   // ES256
                        { type: "public-key", alg: -257 }  // RS256
                    ],
                    authenticatorSelection: {
                        authenticatorAttachment: "platform",
                        userVerification: "required",
                        residentKey: "discouraged"
                    },
                    excludeCredentials:
                        (o.excludeIds || []).map(id => ({
                            type: "public-key",
                            id: fpB64urlToBuf(id),
                            transports: ["internal"]
                        })),
                    attestation: "none",
                    timeout: 60000
                }
            });

        const response = credential && credential.response;

        const publicKey =
            response && typeof response.getPublicKey === "function"
                ? response.getPublicKey()
                : null;

        if (!publicKey) {

            fingerprintPanelBusy = false;

            if (currentAccountView === "fingerprint") {
                drawFingerprintPanel(
                    "This browser can't finish fingerprint setup. Try an up-to-date Chrome, Safari or Edge."
                );
            }

            return;
        }

        socket.emit("fingerprint-register-finish", {
            credentialId: fpBufToB64url(credential.rawId),
            publicKey: fpBufToB64url(publicKey),
            alg: response.getPublicKeyAlgorithm(),
            clientDataJSON: fpBufToB64url(response.clientDataJSON)
        });

    } catch (err) {

        fingerprintPanelBusy = false;

        if (currentAccountView === "fingerprint") {
            drawFingerprintPanel(fingerprintErrorMessage(err));
        }
    }
});

function startFingerprintDisable() {

    if (fingerprintPanelBusy) return;

    fingerprintPanelBusy = true;
    drawFingerprintPanel(null, "Confirm with your fingerprint to turn this off…");

    socket.emit("fingerprint-disable-begin");
}

socket.on("fingerprint-disable-options", async (o = {}) => {

    try {

        const credential =
            await navigator.credentials.get({
                publicKey: {
                    challenge: fpB64urlToBuf(o.challenge),
                    rpId: o.rpId,
                    allowCredentials:
                        (o.credentialIds || []).map(id => ({
                            type: "public-key",
                            id: fpB64urlToBuf(id),
                            transports: ["internal"]
                        })),
                    userVerification: "required",
                    timeout: 60000
                }
            });

        if (!credential) throw new Error("no credential");

        socket.emit("fingerprint-disable-finish", {
            assertion: {
                credentialId: fpBufToB64url(credential.rawId),
                authenticatorData: fpBufToB64url(credential.response.authenticatorData),
                clientDataJSON: fpBufToB64url(credential.response.clientDataJSON),
                signature: fpBufToB64url(credential.response.signature)
            }
        });

    } catch (err) {

        fingerprintPanelBusy = false;

        if (currentAccountView === "fingerprint") {
            drawFingerprintPanel(fingerprintErrorMessage(err));
        }
    }
});


// ============================================================
// TWO-STEP VERIFICATION PANEL (WhatsApp Settings > Account >
// Two-step verification)
// ============================================================

// what the panel is currently doing, so a "two-step-status" or
// "two-step-error" reply knows how to redraw it: null (just showing
// current status), "set" (choosing a new PIN), "change" (entering
// old + new PIN), or "disable" (confirming PIN to turn it off)
let twoStepMode = null;
let twoStepEnabled = false;

function renderTwoStepPanel() {

    if (!accountPanelBody) return;

    accountPanelBody.innerHTML = `<div class="empty-panel">Loading…</div>`;

    twoStepMode = null;

    socket.emit("get-two-step-status");
}

socket.on("two-step-status", ({ enabled, justChanged } = {}) => {

    twoStepEnabled = !!enabled;

    if (currentAccountView !== "two-step") return;

    if (justChanged) {
        twoStepMode = null;
    }

    drawTwoStepPanel();
});

socket.on("two-step-error", ({ message } = {}) => {

    if (currentAccountView !== "two-step") return;

    drawTwoStepPanel(message || "Something went wrong. Please try again.");
});

function drawTwoStepPanel(errorMessage) {

    if (!accountPanelBody) return;

    accountPanelBody.innerHTML = "";

    const status = document.createElement("div");
    status.className = "two-step-status-row" + (twoStepEnabled ? " on" : "");
    status.innerHTML = `
        <i class="fa-solid ${twoStepEnabled ? "fa-shield-halved" : "fa-shield"}"></i>
        <span>
            <strong>${twoStepEnabled ? "Two-step verification is on" : "Two-step verification is off"}</strong>
            <small>${twoStepEnabled
                ? "A 6-digit PIN is required whenever you sign in."
                : "Add a 6-digit PIN so no one can sign into your account with just your phone number."}</small>
        </span>
    `;
    accountPanelBody.appendChild(status);

    if (errorMessage) {
        const err = document.createElement("p");
        err.className = "panel-inline-msg";
        err.textContent = errorMessage;
        accountPanelBody.appendChild(err);
    }

    // ---- mode: nothing open yet - just the action button(s) ----
    if (!twoStepMode) {

        if (!twoStepEnabled) {

            const enableBtn = document.createElement("button");
            enableBtn.type = "button";
            enableBtn.className = "panel-action-full";
            enableBtn.innerHTML = `<i class="fa-solid fa-lock"></i> Turn on`;
            enableBtn.addEventListener("click", () => {
                twoStepMode = "set";
                drawTwoStepPanel();
            });
            accountPanelBody.appendChild(enableBtn);

        } else {

            const changeBtn = document.createElement("button");
            changeBtn.type = "button";
            changeBtn.className = "panel-action-full";
            changeBtn.innerHTML = `<i class="fa-solid fa-key"></i> Change PIN`;
            changeBtn.addEventListener("click", () => {
                twoStepMode = "change";
                drawTwoStepPanel();
            });
            accountPanelBody.appendChild(changeBtn);

            const disableBtn = document.createElement("button");
            disableBtn.type = "button";
            disableBtn.className = "panel-action-full danger";
            disableBtn.innerHTML = `<i class="fa-solid fa-lock-open"></i> Turn off`;
            disableBtn.addEventListener("click", () => {
                twoStepMode = "disable";
                drawTwoStepPanel();
            });
            accountPanelBody.appendChild(disableBtn);
        }

        const note = document.createElement("p");
        note.className = "settings-hint";
        note.style.padding = "12px 4px 0";
        note.textContent = twoStepEnabled
            ? "If you forget your PIN, there's currently no recovery - you'd need to delete and recreate your account."
            : "There's no email recovery yet, so keep your PIN somewhere safe once it's set.";
        accountPanelBody.appendChild(note);

        return;
    }

    // ---- mode: "set" - choose a new PIN (account has none yet) ----
    if (twoStepMode === "set") {

        const pinInput = document.createElement("input");
        pinInput.type = "password";
        pinInput.inputMode = "numeric";
        pinInput.maxLength = 6;
        pinInput.className = "panel-text-input";
        pinInput.placeholder = "Enter a 6-digit PIN";
        accountPanelBody.appendChild(pinInput);

        const confirmInput = document.createElement("input");
        confirmInput.type = "password";
        confirmInput.inputMode = "numeric";
        confirmInput.maxLength = 6;
        confirmInput.className = "panel-text-input";
        confirmInput.placeholder = "Confirm your PIN";
        accountPanelBody.appendChild(confirmInput);

        [pinInput, confirmInput].forEach(inp => {
            inp.addEventListener("input", () => {
                inp.value = inp.value.replace(/\D/g, "").slice(0, 6);
            });
        });

        const saveBtn = document.createElement("button");
        saveBtn.type = "button";
        saveBtn.className = "panel-action-full";
        saveBtn.innerHTML = `<i class="fa-solid fa-check"></i> Save PIN`;
        saveBtn.addEventListener("click", () => {

            if (!/^\d{6}$/.test(pinInput.value)) {
                drawTwoStepPanel("Your PIN must be exactly 6 digits.");
                return;
            }

            if (pinInput.value !== confirmInput.value) {
                drawTwoStepPanel("Those PINs don't match.");
                return;
            }

            saveBtn.disabled = true;
            socket.emit("set-two-step-pin", { pin: pinInput.value });
        });
        accountPanelBody.appendChild(saveBtn);

        appendCancelBtn();
        pinInput.focus();

        return;
    }

    // ---- mode: "change" - current PIN + new PIN (account has one) ----
    if (twoStepMode === "change") {

        const oldInput = document.createElement("input");
        oldInput.type = "password";
        oldInput.inputMode = "numeric";
        oldInput.maxLength = 6;
        oldInput.className = "panel-text-input";
        oldInput.placeholder = "Current PIN";
        accountPanelBody.appendChild(oldInput);

        const newInput = document.createElement("input");
        newInput.type = "password";
        newInput.inputMode = "numeric";
        newInput.maxLength = 6;
        newInput.className = "panel-text-input";
        newInput.placeholder = "New 6-digit PIN";
        accountPanelBody.appendChild(newInput);

        const confirmInput = document.createElement("input");
        confirmInput.type = "password";
        confirmInput.inputMode = "numeric";
        confirmInput.maxLength = 6;
        confirmInput.className = "panel-text-input";
        confirmInput.placeholder = "Confirm new PIN";
        accountPanelBody.appendChild(confirmInput);

        [oldInput, newInput, confirmInput].forEach(inp => {
            inp.addEventListener("input", () => {
                inp.value = inp.value.replace(/\D/g, "").slice(0, 6);
            });
        });

        const saveBtn = document.createElement("button");
        saveBtn.type = "button";
        saveBtn.className = "panel-action-full";
        saveBtn.innerHTML = `<i class="fa-solid fa-check"></i> Save new PIN`;
        saveBtn.addEventListener("click", () => {

            if (!/^\d{6}$/.test(newInput.value)) {
                drawTwoStepPanel("Your new PIN must be exactly 6 digits.");
                return;
            }

            if (newInput.value !== confirmInput.value) {
                drawTwoStepPanel("Those new PINs don't match.");
                return;
            }

            saveBtn.disabled = true;
            socket.emit("change-two-step-pin", { oldPin: oldInput.value, newPin: newInput.value });
        });
        accountPanelBody.appendChild(saveBtn);

        appendCancelBtn();
        oldInput.focus();

        return;
    }

    // ---- mode: "disable" - confirm current PIN, then turn off ----
    if (twoStepMode === "disable") {

        const pinInput = document.createElement("input");
        pinInput.type = "password";
        pinInput.inputMode = "numeric";
        pinInput.maxLength = 6;
        pinInput.className = "panel-text-input";
        pinInput.placeholder = "Enter your PIN to confirm";
        pinInput.addEventListener("input", () => {
            pinInput.value = pinInput.value.replace(/\D/g, "").slice(0, 6);
        });
        accountPanelBody.appendChild(pinInput);

        const confirmBtn = document.createElement("button");
        confirmBtn.type = "button";
        confirmBtn.className = "panel-action-full danger";
        confirmBtn.innerHTML = `<i class="fa-solid fa-lock-open"></i> Turn off two-step verification`;
        confirmBtn.addEventListener("click", () => {

            if (!/^\d{6}$/.test(pinInput.value)) {
                drawTwoStepPanel("Enter your current 6-digit PIN.");
                return;
            }

            confirmBtn.disabled = true;
            socket.emit("disable-two-step-pin", { pin: pinInput.value });
        });
        accountPanelBody.appendChild(confirmBtn);

        appendCancelBtn();
        pinInput.focus();

        return;
    }

    function appendCancelBtn() {
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button";
        cancelBtn.className = "panel-action-full";
        cancelBtn.innerHTML = `<i class="fa-solid fa-xmark"></i> Cancel`;
        cancelBtn.addEventListener("click", () => {
            twoStepMode = null;
            drawTwoStepPanel();
        });
        accountPanelBody.appendChild(cancelBtn);
    }
}


// ============================================================
// CHANGE NUMBER PANEL (WhatsApp Settings > Account > Change number)
// ============================================================

function renderChangeNumberPanel() {

    if (!accountPanelBody) return;

    drawChangeNumberPanel();
}

function drawChangeNumberPanel(errorMessage) {

    if (!accountPanelBody || currentAccountView !== "change-number") return;

    accountPanelBody.innerHTML = "";

    const intro = document.createElement("p");
    intro.className = "settings-hint";
    intro.style.padding = "0 4px 8px";
    intro.textContent =
        `Your current number is ${myAccountPhone || "not set"}. ` +
        "Moving to a new number keeps your name, chats, friends and settings exactly as they are.";
    accountPanelBody.appendChild(intro);

    if (errorMessage) {
        const err = document.createElement("p");
        err.className = "panel-inline-msg";
        err.textContent = errorMessage;
        accountPanelBody.appendChild(err);
    }

    const newNumberInput = document.createElement("input");
    newNumberInput.type = "tel";
    newNumberInput.inputMode = "tel";
    newNumberInput.className = "panel-text-input";
    newNumberInput.placeholder = "New phone number, e.g. 0712345678";
    accountPanelBody.appendChild(newNumberInput);

    let pinInput = null;

    if (twoStepEnabled) {

        pinInput = document.createElement("input");
        pinInput.type = "password";
        pinInput.inputMode = "numeric";
        pinInput.maxLength = 6;
        pinInput.className = "panel-text-input";
        pinInput.placeholder = "Two-step verification PIN";
        pinInput.addEventListener("input", () => {
            pinInput.value = pinInput.value.replace(/\D/g, "").slice(0, 6);
        });
        accountPanelBody.appendChild(pinInput);
    }

    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "panel-action-full";
    confirmBtn.innerHTML = `<i class="fa-solid fa-check"></i> Change number`;
    confirmBtn.addEventListener("click", () => {

        const newPhone = newNumberInput.value.trim();

        if (!newPhone) {
            drawChangeNumberPanel("Enter the new number you'd like to use.");
            return;
        }

        if (!isValidKenyanMobile(newPhone)) {
            drawChangeNumberPanel("Enter a valid Safaricom or Airtel number.");
            return;
        }

        if (twoStepEnabled && !/^\d{6}$/.test(pinInput.value)) {
            drawChangeNumberPanel("Enter your 6-digit two-step verification PIN.");
            return;
        }

        confirmBtn.disabled = true;
        socket.emit("change-number", {
            newPhone,
            pin: pinInput ? pinInput.value : undefined
        });
    });
    accountPanelBody.appendChild(confirmBtn);

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "panel-action-full";
    cancelBtn.innerHTML = `<i class="fa-solid fa-xmark"></i> Cancel`;
    cancelBtn.addEventListener("click", () => {
        renderAccountPanel("account");
    });
    accountPanelBody.appendChild(cancelBtn);

    newNumberInput.focus();
}

socket.on("change-number-done", ({ phone } = {}) => {

    myAccountPhone = phone || myAccountPhone;
    localStorage.setItem("siteChatPhone", myAccountPhone);

    showNiceAlert(
        `Your number has been changed to ${myAccountPhone}.`,
        { title: "Number changed", icon: "fa-mobile-screen-button", onClose: () => {
            renderAccountPanel("account");
        } }
    );
});

socket.on("change-number-error", ({ message } = {}) => {
    drawChangeNumberPanel(message || "Something went wrong. Please try again.");
});


// ============================================================
// STORAGE AND DATA PANEL (WhatsApp Settings > Storage and data)
// ============================================================

function humanFileSize(bytes) {
    if (!bytes || bytes <= 0) return "0 KB";
    const kb = bytes / 1024;
    if (kb < 1024) return `${Math.max(1, Math.round(kb))} KB`;
    const mb = kb / 1024;
    if (mb < 1024) return `${mb.toFixed(mb < 10 ? 2 : 1)} MB`;
    return `${(mb / 1024).toFixed(2)} GB`;
}

// Walks every conversation this device knows about and totals up the
// size of its media attachments (images/video/audio/files carry a
// `size` in bytes, set by the /upload endpoint). Mirrors WhatsApp's
// Settings > Storage and data > Manage storage screen.
function computeChatStorageBreakdown() {

    const rows = [];

    Object.keys(conversations || {}).forEach((chatId) => {

        const msgs = conversations[chatId] || [];
        let bytes = 0;
        let mediaCount = 0;

        msgs.forEach((m) => {
            const att = m.attachment;
            if (!att || att.deletedForEveryone) return;
            if (typeof att.size === "number" && att.size > 0) {
                bytes += att.size;
                mediaCount += 1;
            }
        });

        if (mediaCount === 0) return;

        const group = myGroups.get(chatId);
        const name =
            (group && group.name) ||
            (friendProfiles[chatId] && friendProfiles[chatId].name) ||
            (usersOnline[chatId] && usersOnline[chatId].name) ||
            "Chat";

        rows.push({ chatId, name, bytes, mediaCount });

    });

    rows.sort((a, b) => b.bytes - a.bytes);

    return rows;
}

function clearMediaForChat(chatId) {

    const msgs = conversations[chatId] || [];

    conversations[chatId] = msgs.filter((m) => {
        // keep plain text and already-deleted placeholders; drop
        // messages whose only content was a sized attachment
        if (!m.attachment) return true;
        if (typeof m.attachment.size !== "number") return true;
        return false;
    });

    if (activeChat && activeChat.id === chatId && typeof renderMessages === "function") {
        renderMessages();
    }

}

function renderStorageDataPanel() {

    if (!accountPanelBody) return;

    accountPanelBody.innerHTML = "";

    const block = document.createElement("div");
    block.className = "settings-block";
    block.innerHTML = `
        <h4 class="settings-heading">Cached files</h4>
        <p class="settings-hint">Photos, styling and app files this device has saved so pages open faster and still work offline.</p>
    `;

    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "panel-action-full danger";
    clearBtn.innerHTML = `<i class="fa-solid fa-broom"></i> Clear cached files`;

    clearBtn.addEventListener("click", async () => {

        clearBtn.disabled = true;
        clearBtn.textContent = "Clearing…";

        try {

            if (window.caches) {
                const keys = await caches.keys();
                await Promise.all(keys.map((key) => caches.delete(key)));
            }

            showNiceAlert(
                "Cached files cleared. They'll be downloaded fresh next time you open the app.",
                { title: "Storage and data", icon: "fa-broom" }
            );

        } catch (error) {

            showNiceAlert(
                "Couldn't clear cached files on this device.",
                { title: "Storage and data", icon: "fa-triangle-exclamation" }
            );

        } finally {

            clearBtn.disabled = false;
            clearBtn.innerHTML = `<i class="fa-solid fa-broom"></i> Clear cached files`;

        }
    });

    block.appendChild(clearBtn);
    accountPanelBody.appendChild(block);

    // ---- Manage storage: per-chat media breakdown ----
    const rows = computeChatStorageBreakdown();
    const totalBytes = rows.reduce((sum, r) => sum + r.bytes, 0);

    const manageBlock = document.createElement("div");
    manageBlock.className = "settings-block";
    manageBlock.innerHTML = `
        <h4 class="settings-heading">Manage storage</h4>
        <p class="settings-hint">${rows.length ? `${humanFileSize(totalBytes)} of media across ${rows.length} chat${rows.length === 1 ? "" : "s"}.` : "No media stored on this device yet."}</p>
    `;

    const list = document.createElement("div");
    list.className = "storage-chat-list";

    const maxBytes = rows.length ? rows[0].bytes : 1;

    rows.forEach((row) => {

        const item = document.createElement("div");
        item.className = "storage-chat-row";

        const barPct = Math.max(4, Math.round((row.bytes / maxBytes) * 100));

        item.innerHTML = `
            <div class="storage-chat-row-top">
                <span class="storage-chat-name">${escapeHtml(row.name)}</span>
                <span class="storage-chat-size">${humanFileSize(row.bytes)}</span>
            </div>
            <div class="storage-chat-bar-track">
                <div class="storage-chat-bar-fill" style="width:${barPct}%"></div>
            </div>
            <div class="storage-chat-row-meta">
                <span>${row.mediaCount} media file${row.mediaCount === 1 ? "" : "s"}</span>
                <button type="button" class="storage-chat-clear-btn" data-chat-id="${escapeHtml(row.chatId)}">Clear media</button>
            </div>
        `;

        list.appendChild(item);

    });

    manageBlock.appendChild(list);
    accountPanelBody.appendChild(manageBlock);

    list.querySelectorAll(".storage-chat-clear-btn").forEach((btn) => {
        btn.addEventListener("click", async () => {

            const chatId = btn.dataset.chatId;
            const row = rows.find(r => r.chatId === chatId);

            const ok = await showNiceConfirm(
                `Delete ${row ? row.mediaCount : "these"} media file${row && row.mediaCount === 1 ? "" : "s"} from ${row ? row.name : "this chat"}? Text messages are kept.`,
                { title: "Clear media", icon: "fa-broom", confirmText: "Clear media" }
            );

            if (!ok) return;

            clearMediaForChat(chatId);
            renderStorageDataPanel();

        });
    });
}


// ============================================================
// HELP PANEL (WhatsApp Settings > Help)
// ============================================================

function renderHelpPanel() {

    if (!accountPanelBody) return;

    accountPanelBody.innerHTML = "";

    const block = document.createElement("div");
    block.className = "settings-block";
    block.innerHTML = `
        <h4 class="settings-heading">Site Chat</h4>
        <p class="settings-hint">
            Site Chat is built for connecting and chatting with people online -
            direct messages, groups, communities, channels, status updates and
            voice/video calls.
        </p>
        <p class="settings-hint">
            Having trouble? Try Storage and data &gt; Clear cached files, or
            log out and back in. If something still looks wrong, use your
            device's feedback option to report it.
        </p>
    `;
    accountPanelBody.appendChild(block);
}


// ============================================================
// CLICK-TO-CHAT LINKS (?startChat=NAME in the URL — like
// wa.me/<number>, but built around this app's own identity: the
// person's display name, which is what actually looks people up
// here). Opened either by pasting the link in a browser, or by
// someone else's "My chat link" share.
// ============================================================

let pendingStartChatName = null;

(function checkForStartChatLinkInUrl() {
    const params = new URLSearchParams(location.search);
    const name = params.get("startChat");
    if (name) pendingStartChatName = name;
})();

function findUserIdByName(name) {

    const target = name.trim().toLowerCase();
    if (!target) return null;

    for (const [id, user] of Object.entries(usersOnline || {})) {
        if (user && user.name && user.name.toLowerCase() === target) return id;
    }

    for (const [id, profile] of Object.entries(friendProfiles || {})) {
        if (profile && profile.name && profile.name.toLowerCase() === target) return id;
    }

    return null;
}

function maybeOpenChatFromLink() {

    if (!pendingStartChatName || !me) return;

    const name = pendingStartChatName;
    pendingStartChatName = null;

    // clean the param out of the url either way, so a refresh doesn't
    // re-trigger this
    history.replaceState(null, "", location.pathname);

    if (name.toLowerCase() === me.name.toLowerCase()) return;

    const id = findUserIdByName(name);

    if (id) {

        if (!friendIds.has(id) && getFriendRelation(id) === "none") {
            handleFriendAction({ id, name: (usersOnline[id] && usersOnline[id].name) || name });
            showNiceAlert(
                `Friend request sent to ${name}. You'll be able to chat once they accept.`,
                { title: "Chat link", icon: "fa-link" }
            );
        }

        openChat(id, (usersOnline[id] && usersOnline[id].name) || name);

        const chatsTabBtn = document.querySelector('[data-sidebar-view="chats"]');
        if (chatsTabBtn) chatsTabBtn.click();

        return;
    }

    showNiceAlert(
        `Couldn't find "${name}" — they may be offline or no longer using Site Chat.`,
        { title: "Chat link", icon: "fa-triangle-exclamation" }
    );

}

const myChatLinkBtn = document.getElementById("myChatLinkBtn");

if (myChatLinkBtn) {

    myChatLinkBtn.addEventListener("click", async () => {

        if (accountMenu) accountMenu.classList.add("hidden");

        if (!me) return;

        const link = `${PUBLIC_SITE_URL}/?startChat=${encodeURIComponent(me.name)}`;

        try {

            if (navigator.share) {
                await navigator.share({
                    title: "Chat with me on Site Chat",
                    text: `Chat with ${me.name} on Site Chat`,
                    url: link
                });
                return;
            }

            await navigator.clipboard.writeText(link);
            showNiceAlert(
                "Your chat link was copied. Anyone who opens it will start a chat with you.",
                { title: "My chat link", icon: "fa-link" }
            );

        } catch (error) {

            if (error && error.name === "AbortError") return;

            showNiceAlert(link, { title: "My chat link", icon: "fa-link" });

        }

    });

}


// ============================================================
// INVITE A FRIEND
// ============================================================

const inviteFriendBtn = document.getElementById("inviteFriendBtn");

if (inviteFriendBtn) {

    inviteFriendBtn.addEventListener("click", async () => {

        if (accountMenu) accountMenu.classList.add("hidden");

        const shareData = {
            title: "Site Chat",
            text: "Come chat with me on Site Chat!",
            url: PUBLIC_SITE_URL
        };

        try {

            if (navigator.share) {
                await navigator.share(shareData);
                return;
            }

            await navigator.clipboard.writeText(shareData.url);
            showNiceAlert(
                "Invite link copied - share it with a friend.",
                { title: "Invite a friend", icon: "fa-user-plus" }
            );

        } catch (error) {

            // AbortError just means they closed the native share sheet -
            // not a real failure, so don't show an error for it
            if (error && error.name === "AbortError") return;

            showNiceAlert(
                "Couldn't share an invite link on this device.",
                { title: "Invite a friend", icon: "fa-triangle-exclamation" }
            );
        }
    });

}


// ============================================================
// SETTINGS PANEL (notification sound + call ringtone)
// ============================================================

function renderSettingsPanel() {

    if (!accountPanelBody) return;


    const section = (kind, heading, hint) => {

        const wrap =
            document.createElement("div");

        wrap.className =
            "settings-block";


        const h =
            document.createElement("h4");

        h.className =
            "settings-heading";

        h.textContent =
            heading;

        wrap.appendChild(h);


        if (hint) {

            const p =
                document.createElement("p");

            p.className =
                "settings-hint";

            p.textContent =
                hint;

            wrap.appendChild(p);

        }


        const list =
            document.createElement("div");

        list.className =
            "sound-options";


        const presets =
            getSoundPresets(kind);

        const currentChoice =
            getSoundChoice(kind);

        const groupName =
            `sound-${kind}`;


        Object.entries(presets).forEach(
            ([key, preset]) => {

                const row =
                    document.createElement("label");

                row.className =
                    "sound-option" +
                    (currentChoice === key ? " selected" : "");

                row.innerHTML = `

                    <input
                        type="radio"
                        name="${groupName}"
                        value="${key}"
                        ${currentChoice === key ? "checked" : ""}>

                    <span>${escapeHtml(preset.label)}</span>

                    <button
                        type="button"
                        class="sound-preview-btn"
                        title="Preview">
                        <i class="fa-solid fa-play"></i>
                    </button>

                `;


                row.querySelector("input").addEventListener(
                    "change",
                    () => {

                        localStorage.setItem(
                            `siteChat${kind}Choice`,
                            key
                        );

                    }
                );


                row.querySelector(".sound-preview-btn").addEventListener(
                    "click",
                    (e) => {

                        e.preventDefault();

                        preset.play(
                            getAudioCtx()
                        );

                    }
                );


                list.appendChild(row);

            }
        );


        // --- custom (uploaded from device) ---

        const customName =
            localStorage.getItem(
                `siteChat${kind}CustomName`
            );

        const customRow =
            document.createElement("label");

        customRow.className =
            "sound-option custom-option" +
            (currentChoice === "custom" ? " selected" : "");

        customRow.innerHTML = `

            <input
                type="radio"
                name="${groupName}"
                value="custom"
                ${currentChoice === "custom" ? "checked" : ""}
                ${!localStorage.getItem(`siteChat${kind}Custom`) ? "disabled" : ""}>

            <span>
                ${
                    customName ?
                        `From device: ${escapeHtml(customName)}` :
                        "From device (none uploaded)"
                }
            </span>

            <button
                type="button"
                class="sound-preview-btn"
                title="Preview"
                ${!localStorage.getItem(`siteChat${kind}Custom`) ? "disabled" : ""}>
                <i class="fa-solid fa-play"></i>
            </button>

        `;


        customRow.querySelector("input").addEventListener(
            "change",
            () => {

                localStorage.setItem(
                    `siteChat${kind}Choice`,
                    "custom"
                );

            }
        );


        customRow.querySelector(".sound-preview-btn").addEventListener(
            "click",
            (e) => {

                e.preventDefault();

                const dataUrl =
                    localStorage.getItem(
                        `siteChat${kind}Custom`
                    );

                if (dataUrl) {

                    new Audio(dataUrl).play().catch(
                        () => {}
                    );

                }

            }
        );


        list.appendChild(customRow);


        // keep the highlighted row in sync with whichever radio is
        // actually checked (works everywhere, not just browsers that
        // support the CSS :has() selector)
        list.addEventListener(
            "change",
            () => {

                list.querySelectorAll(".sound-option").forEach(
                    row => {

                        const input =
                            row.querySelector('input[type="radio"]');

                        row.classList.toggle(
                            "selected",
                            Boolean(input && input.checked)
                        );

                    }
                );

            }
        );


        // --- upload button ---

        const uploadBtn =
            document.createElement("button");

        uploadBtn.type =
            "button";

        uploadBtn.className =
            "sound-upload-btn";

        uploadBtn.innerHTML = `
            <i class="fa-solid fa-upload"></i>
            Upload a sound from your device
        `;


        const fileInput =
            document.createElement("input");

        fileInput.type =
            "file";

        fileInput.accept =
            "audio/*";

        fileInput.hidden =
            true;


        uploadBtn.addEventListener(
            "click",
            () =>
                fileInput.click()
        );


        fileInput.addEventListener(
            "change",
            async () => {

                const file =
                    fileInput.files &&
                    fileInput.files[0];

                if (!file) return;

                try {

                    await handleCustomSoundUpload(
                        kind,
                        file
                    );

                    localStorage.setItem(
                        `siteChat${kind}CustomName`,
                        file.name
                    );

                    renderSettingsPanel();

                }

                catch (err) {

                    showNiceAlert(
                        err.message ||
                        "Couldn't upload that sound.",
                        { title: "Sound upload", icon: "fa-volume-high" }
                    );

                }

                fileInput.value =
                    "";

            }
        );


        wrap.appendChild(list);
        wrap.appendChild(uploadBtn);
        wrap.appendChild(fileInput);


        return wrap;

    };


    const themeBlock = document.createElement("div");
    themeBlock.className = "settings-block";
    themeBlock.innerHTML = `<h4 class="settings-heading">Theme</h4>`;

    const themeToggle = document.createElement("label");
    themeToggle.className = "group-info-toggle-row";
    themeToggle.innerHTML = `
        <span>
            <strong>Dark theme</strong>
            <small>Switch between light and dark</small>
        </span>
        <input type="checkbox" ${document.documentElement.dataset.theme === "dark" ? "checked" : ""}>
    `;

    themeToggle.querySelector("input").addEventListener("change", (e) => {
        setAppTheme(e.target.checked ? "dark" : "light");
    });

    themeBlock.appendChild(themeToggle);
    accountPanelBody.appendChild(themeBlock);

    accountPanelBody.appendChild(
        section(
            "Notification",
            "Message notification sound",
            "Plays when you receive a new message. \"Phone default\" uses your phone's own notification sound"
        )
    );

    accountPanelBody.appendChild(
        section(
            "Ringtone",
            "Call ringtone",
            "Plays while an incoming call is ringing. \"Phone default\" uses your phone's notification sound and vibration"
        )
    );

    accountPanelBody.appendChild(
        renderDisappearingDefaultSection()
    );

}


// ============================================================
// SETTINGS: DEFAULT DISAPPEARING MESSAGES
// (applied automatically to brand-new conversations; an existing
// conversation's own setting, changed from its chat header, always
// wins over this default)
// ============================================================

function getDefaultDisappearingSeconds() {

    return Number(
        localStorage.getItem("siteChatDisappearingDefault") || 0
    );

}

function renderDisappearingDefaultSection() {

    const wrap = document.createElement("div");
    wrap.className = "settings-block";

    const h = document.createElement("h4");
    h.className = "settings-heading";
    h.textContent = "Disappearing messages";
    wrap.appendChild(h);

    const hint = document.createElement("p");
    hint.className = "settings-hint";
    hint.textContent =
        "Default for new conversations you start. You can still change it per-chat from the clock icon in that chat's header.";
    wrap.appendChild(hint);

    const list = document.createElement("div");
    list.className = "sound-options";

    const current = getDefaultDisappearingSeconds();
    const groupName = "disappearingDefault";

    DISAPPEARING_OPTIONS.forEach(opt => {

        const row = document.createElement("label");
        row.className =
            "sound-option" +
            (current === opt.seconds ? " selected" : "");

        row.innerHTML = `
            <input
                type="radio"
                name="${groupName}"
                value="${opt.seconds}"
                ${current === opt.seconds ? "checked" : ""}>
            <span>${opt.label}</span>
        `;

        row.querySelector("input").addEventListener("change", () => {

            localStorage.setItem(
                "siteChatDisappearingDefault",
                String(opt.seconds)
            );

            list.querySelectorAll(".sound-option").forEach(r =>
                r.classList.remove("selected")
            );

            row.classList.add("selected");

        });

        list.appendChild(row);

    });

    wrap.appendChild(list);

    return wrap;

}


// ============================================================
// ACCOUNT PERSON
// ============================================================

function makePanelPerson(
    u,
    isFriend
) {

    const row =
        document.createElement(
            "div"
        );


    row.className =
        "panel-person";


    const relation =
        getFriendRelation(
            u.id
        );


    const online =
        Boolean(
            usersOnline[u.id]
        );


    row.innerHTML = `

        <div class="panel-avatar">
            ${avatarMarkup(
                u.name,
                u.avatar
            )}
        </div>

        <span class="dot"></span>

        <div class="panel-person-info">

            <div class="panel-person-name">
                ${escapeHtml(
                    u.name
                )}
            </div>

            <div class="panel-person-status ${
                online
                    ? "online"
                    : ""
            }">

                ${
                    online
                        ? "Online"
                        : "Offline"
                }

            </div>

        </div>

        <div class="panel-actions"></div>

    `;


    const actions =
        row.querySelector(
            ".panel-actions"
        );


    if (
        isFriend
    ) {

        const chat =
            document.createElement(
                "button"
            );


        chat.className =
            "panel-action";


        chat.textContent =
            "Chat";


        chat.addEventListener(
            "click",
            () => {

                openChat(
                    u.id,
                    u.name
                );


                if (closeAccountPanel) {

                    closeAccountPanel.click();

                }

            }
        );


        actions.appendChild(
            chat
        );


        const remove =
            document.createElement(
                "button"
            );


        remove.className =
            "panel-action danger";


        remove.textContent =
            "Remove";


        remove.addEventListener(
            "click",
            () =>
                removeFriend(u)
        );


        actions.appendChild(
            remove
        );

    }


    else if (
        relation === "friend"
    ) {

        const chat =
            document.createElement(
                "button"
            );


        chat.className =
            "panel-action";


        chat.textContent =
            "Chat";


        chat.addEventListener(
            "click",
            () => {

                openChat(
                    u.id,
                    u.name
                );


                if (closeAccountPanel) {

                    closeAccountPanel.click();

                }

            }
        );


        actions.appendChild(
            chat
        );

    }


    else if (
        relation === "pending"
    ) {

        const pending =
            document.createElement(
                "button"
            );


        pending.className =
            "panel-action";


        pending.textContent =
            "Requested";


        pending.disabled =
            true;


        actions.appendChild(
            pending
        );

    }


    else if (
        relation === "incoming"
    ) {

        const accept =
            document.createElement(
                "button"
            );


        accept.className =
            "panel-action primary";


        accept.textContent =
            "Confirm";


        accept.addEventListener(
            "click",
            () =>
                respondToRequest(
                    u,
                    true
                )
        );


        actions.appendChild(
            accept
        );

    }


    else {

        const add =
            document.createElement(
                "button"
            );


        add.className =
            "panel-action primary";


        add.textContent =
            "Add friend";


        add.addEventListener(
            "click",
            () => {

                handleFriendAction(
                    u
                );


                renderAccountPanel(
                    "online"
                );

            }
        );


        actions.appendChild(
            add
        );

    }


    return row;

}


// ============================================================
// RESPOND TO FRIEND REQUEST
// ============================================================

function respondToRequest(
    user,
    accept
) {

    socket.emit(
        "friend-request-response",
        {
            requestId: user.id,
            fromId: user.id,
            accept
        }
    );


    if (accept) {

        friendIds.add(
            user.id
        );

    }


    pendingReceived.delete(
        user.id
    );


    saveFriendState();

    updateCounts();

    renderFriendsList();

    renderAccountPanel(
        "requests"
    );

    refreshPeopleList();

}


// ============================================================
// REMOVE FRIEND
// ============================================================

async function removeFriend(
    user
) {

    const ok = await showNiceConfirm(
        `Remove ${user.name} from your friends?`,
        { title: "Remove friend", icon: "fa-user-minus", confirmText: "Remove" }
    );

    if (!ok) {

        return;

    }


    friendIds.delete(
        user.id
    );


    saveFriendState();

    updateCounts();

    renderFriendsList();

    renderAccountPanel(
        "friends"
    );

    refreshPeopleList();


    socket.emit(
        "friend-remove",
        {
            toId: user.id
        }
    );

}


// ============================================================
// EMPTY PANEL
// ============================================================

function emptyPanel(
    text
) {

    if (!accountPanelBody) {
        return;
    }


    const div =
        document.createElement(
            "div"
        );


    div.className =
        "empty-panel";


    div.textContent =
        text;


    accountPanelBody.appendChild(
        div
    );

}


// ============================================================
// LOGOUT
// ============================================================

if (logoutBtn) {

    logoutBtn.addEventListener(
        "click",
        () => {

            localStorage.removeItem(
                "siteChatName"
            );

            localStorage.removeItem(
                "siteChatPhone"
            );


            if (
                socket.connected
            ) {

                socket.emit(
                    "logout"
                );

            }


            location.reload();

        }
    );

}


// ============================================================
// DELETE ACCOUNT
// ============================================================

if (deleteAccountBtn) {

    deleteAccountBtn.addEventListener(
        "click",
        async () => {

            const confirmed = await showNiceConfirm(
                "This permanently deletes your account. You'll need to create a new account to join the chat again. This can't be undone.",
                {
                    title: "Delete account?",
                    icon: "fa-trash-can",
                    danger: true,
                    confirmText: "Delete account",
                    cancelText: "Cancel"
                }
            );

            if (!confirmed) return;

            if (deleteAccountBtn) {
                deleteAccountBtn.disabled = true;
            }

            socket.emit("delete-account");

        }
    );

}

socket.on("account-deleted", () => {

    localStorage.removeItem("siteChatName");
    localStorage.removeItem("siteChatPhone");

    // a fresh reload is the simplest way to drop every bit of
    // in-memory session state and land back on a clean join screen
    location.reload();

});

socket.on("account-delete-error", ({ message } = {}) => {

    if (deleteAccountBtn) {
        deleteAccountBtn.disabled = false;
    }

    showNiceAlert(
        message || "Couldn't delete your account. Please try again.",
        { title: "Couldn't delete account", icon: "fa-triangle-exclamation" }
    );

});


// ============================================================
// OPEN CHAT
// ============================================================

function openChat(
    id,
    name,
    groupInfo
) {

    activeChat =
        groupInfo
            ? {
                id,
                name,
                isGroup: true,
                memberIds: groupInfo.memberIds || [],
                adminIds: groupInfo.adminIds || [],
                icon: groupInfo.icon || null,
                description: groupInfo.description || "",
                adminsOnlyMessages: !!groupInfo.adminsOnlyMessages
            }
            : { id, name };


    if (unreadCounts[id]) {

        delete unreadCounts[id];

        renderFriendsList();
        renderGroupsList();

    }


    if (chatWith) {

        chatWith.textContent =
            name;

    }


    if (chatStatus) {

        chatStatus.textContent =
            activeChat.isGroup
                ? `${activeChat.memberIds.length} members`
                : (usersOnline[id] ? "Online" : "Offline");

        // ask the server for a proper "last seen ..." line - it may
        // come back empty if the other person has hidden theirs
        if (!activeChat.isGroup && !usersOnline[id]) {
            socket.emit("get-last-seen", { userId: id });
        }

    }


    if (headerActions) {

        headerActions.hidden =
            false;

    }

    if (!activeChat.isGroup && !getPersonPhone(id)) {
        socket.emit("get-contact-info", { ids: [id] });
    }

    syncChatHeaderPhone();


    // on phone, opening a chat takes over the full screen; the
    // back button (chatBackBtn) reverses this. Harmless on wider
    // screens, since only the phone media query reacts to it.
    if (app) {

        app.classList.add(
            "chat-open"
        );

    }


    if (composer) {

        composer.hidden =
            false;

    }


    document
        .querySelectorAll(
            ".friend-item, .group-item"
        )
        .forEach(
            item => {

                item.classList.toggle(
                    "active",
                    item.dataset.id === id
                );

            }
        );


    clearReplyPreview();
    hideTypingBubble();
    closeMentionDropdown();
    currentMentionIds.clear();

    renderPinnedBanner();
    updateAdminsOnlyComposerLock();

    // ask the server for what's already been saved for this
    // conversation (and where we/they last reached) the first time
    // we open it this session; after that we already have it live
    if (!historyLoaded.has(id)) {

        if (activeChat.isGroup) {
            socket.emit("get-group-history", { groupId: id });
        } else {
            socket.emit("get-history", { toId: id });
        }

    } else {

        renderMessages();
        scrollToLastReadPosition(id);
        updateDisappearingToggleUI(id);

    }

}

// ============================================================
// DISAPPEARING MESSAGES
// ============================================================

function updateDisappearingToggleUI(id) {

    if (!disappearingBtn) return;

    const setting =
        disappearingSettings[id] || { enabled: false, seconds: 0 };

    disappearingBtn.classList.toggle(
        "disappearing-btn-active",
        !!setting.enabled
    );

    disappearingBtn.title =
        setting.enabled
            ? `Disappearing messages: ${
                DISAPPEARING_OPTIONS.find(o => o.seconds === setting.seconds)?.label || "on"
            }`
            : "Disappearing messages";

    renderDisappearingMenu(id);

}

function renderDisappearingMenu(id) {

    if (!disappearingOptions) return;

    const setting =
        disappearingSettings[id] || { enabled: false, seconds: 0 };

    disappearingOptions.innerHTML = "";

    DISAPPEARING_OPTIONS.forEach(opt => {

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "disappearing-option";

        const selected =
            (setting.seconds || 0) === opt.seconds;

        if (selected) btn.classList.add("selected");

        btn.innerHTML = `
            <span>${opt.label}</span>
            ${selected ? '<i class="fa-solid fa-check"></i>' : ""}
        `;

        btn.addEventListener("click", () => {

            socket.emit("set-disappearing", { toId: id, seconds: opt.seconds });
            disappearingMenu.classList.add("hidden");

            if (disappearingBtn) {
                disappearingBtn.setAttribute("aria-expanded", "false");
            }

        });

        disappearingOptions.appendChild(btn);

    });

}

if (disappearingBtn) {

    disappearingBtn.addEventListener("click", (e) => {

        e.stopPropagation();

        if (!activeChat || !disappearingMenu) return;

        const opening = disappearingMenu.classList.contains("hidden");

        disappearingMenu.classList.toggle("hidden", !opening);
        disappearingBtn.setAttribute("aria-expanded", String(opening));

        if (opening) renderDisappearingMenu(activeChat.id);

    });

}

document.addEventListener("click", () => {

    if (disappearingMenu && !disappearingMenu.classList.contains("hidden")) {
        disappearingMenu.classList.add("hidden");
        if (disappearingBtn) disappearingBtn.setAttribute("aria-expanded", "false");
    }

});

if (disappearingMenu) {
    disappearingMenu.addEventListener("click", (e) => e.stopPropagation());
}

socket.on("disappearing-updated", ({ toId, enabled, seconds, fromName } = {}) => {

    if (!toId) return;

    disappearingSettings[toId] = { enabled: !!enabled, seconds: seconds || 0 };

    if (activeChat && activeChat.id === toId) {
        updateDisappearingToggleUI(toId);
    }

    // let both people see a small system note about the change, same
    // as "X joined the chat" style notices elsewhere in this app
    if (activeChat && activeChat.id === toId) {

        const label =
            enabled
                ? `disappearing messages turned on (${
                    DISAPPEARING_OPTIONS.find(o => o.seconds === seconds)?.label || ""
                })`
                : "disappearing messages turned off";

        const who =
            fromName && me && fromName !== me.name
                ? fromName
                : "You";

        appendSystemMessage(`${who} ${label}`);

    }

});


if (sendBtn) {

    sendBtn.addEventListener(
        "click",
        sendText
    );

}


if (textInput) {

    textInput.addEventListener(
        "keydown",
        (e) => {

            if (
                e.key === "Enter"
            ) {

                sendText();

            }

        }
    );

}


// ============================================================
// TEXT FORMATTING SHORTCUTS (bold / italic / strikethrough /
// monospace) — same keys as WhatsApp Desktop: wraps the current
// selection (or inserts empty markers at the caret) with the
// WhatsApp-style markdown characters, which appendFormattedText()
// then renders as real <b>/<i>/<s>/<code> when the message shows up.
// ============================================================

function wrapComposerSelection(marker) {

    if (!textInput) return;

    const start = textInput.selectionStart ?? textInput.value.length;
    const end = textInput.selectionEnd ?? textInput.value.length;
    const value = textInput.value;

    const selected = value.slice(start, end);

    textInput.value =
        value.slice(0, start) +
        marker + selected + marker +
        value.slice(end);

    textInput.focus();

    if (selected) {
        // keep the (now wrapped) text selected so repeating the
        // shortcut un-wraps it, like WhatsApp Desktop does
        textInput.setSelectionRange(start + marker.length, end + marker.length);
    } else {
        const caret = start + marker.length;
        textInput.setSelectionRange(caret, caret);
    }

    if (typeof renderMentionDropdown === "function") renderMentionDropdown();

}

if (textInput) {

    textInput.addEventListener("keydown", (e) => {

        const ctrlOrCmd = e.ctrlKey || e.metaKey;
        if (!ctrlOrCmd) return;

        const key = e.key.toLowerCase();

        if (key === "b") {
            e.preventDefault();
            wrapComposerSelection("*");
        } else if (key === "i") {
            e.preventDefault();
            wrapComposerSelection("_");
        } else if (e.shiftKey && key === "x") {
            e.preventDefault();
            wrapComposerSelection("~");
        } else if (e.shiftKey && key === "m") {
            e.preventDefault();
            wrapComposerSelection("```");
        }

    });

}


// ---- @mentions (group chats only) ----

const currentMentionIds = new Set();

// members other than yourself, for the @mention picker
function mentionCandidates() {

    if (!activeChat || !activeChat.isGroup || !me) return [];

    return activeChat.memberIds
        .filter(id => id !== me.id)
        .map(id => ({
            id,
            name: (usersOnline[id] && usersOnline[id].name) || (friendProfiles[id] && friendProfiles[id].name) || id
        }));
}

// finds an in-progress "@fragment" ending at the cursor, if any
function currentMentionQuery() {

    if (!textInput) return null;

    const caret = textInput.selectionStart || 0;
    const upToCaret = textInput.value.slice(0, caret);
    const match = upToCaret.match(/(?:^|\s)@([a-zA-Z0-9._-]*)$/);

    if (!match) return null;

    return { fragment: match[1], start: caret - match[1].length - 1 };
}

function closeMentionDropdown() {
    if (mentionDropdown) mentionDropdown.classList.add("hidden");
}

function renderMentionDropdown() {

    if (!mentionDropdown || !textInput) return;

    const query = currentMentionQuery();

    if (!query || !activeChat || !activeChat.isGroup) {
        closeMentionDropdown();
        return;
    }

    const fragment = query.fragment.toLowerCase();

    const options = mentionCandidates()
        .filter(p => p.name.toLowerCase().startsWith(fragment))
        .slice(0, 6);

    // "everyone" always shows up as an option, same as WhatsApp's @all
    if ("everyone".startsWith(fragment)) {
        options.unshift({ id: null, name: "everyone" });
    }

    if (!options.length) {
        closeMentionDropdown();
        return;
    }

    mentionDropdown.innerHTML =
        options.map(p => `
            <button type="button" class="mention-option" data-id="${p.id || ""}" data-name="${escapeHtml(p.name)}">
                ${p.id ? '<i class="fa-solid fa-user"></i>' : '<i class="fa-solid fa-user-group"></i>'}
                ${escapeHtml(p.name)}
            </button>
        `).join("");

    mentionDropdown.querySelectorAll("[data-name]").forEach((btn) => {
        btn.addEventListener("click", () => {

            const name = btn.dataset.name;
            const id = btn.dataset.id;

            const before = textInput.value.slice(0, query.start);
            const after = textInput.value.slice(textInput.selectionStart || 0);

            textInput.value = `${before}@${name} ${after}`;

            if (id) currentMentionIds.add(id);

            const newCaret = (before + "@" + name + " ").length;
            textInput.focus();
            textInput.setSelectionRange(newCaret, newCaret);

            closeMentionDropdown();
        });
    });

    mentionDropdown.classList.remove("hidden");
}

if (textInput) {
    textInput.addEventListener("input", renderMentionDropdown);
    textInput.addEventListener("keyup", (e) => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") renderMentionDropdown();
    });
    textInput.addEventListener("blur", () => setTimeout(closeMentionDropdown, 150));
}


// ---- typing indicator: let the other side know we're typing ----

let lastTypingEmitAt = 0;

if (textInput) {

    textInput.addEventListener("input", () => {

        if (!activeChat) return;

        const now = Date.now();

        // throttle to at most once every 1.5s so we don't spam the socket
        if (now - lastTypingEmitAt < 1500) return;

        lastTypingEmitAt = now;
        socket.emit("typing", activeChat.id);
    });

}

const typingTimers = {};

socket.on("typing", ({ fromId, toId }) => {

    // for a 1:1 chat the relevant id is the sender (fromId); for a
    // group chat it's the group itself (toId) - either way, only
    // react if that's the conversation currently open
    if (!activeChat || (fromId !== activeChat.id && toId !== activeChat.id)) return;

    const isGroup = activeChat.isGroup;
    const label = isGroup ? ((usersOnline[fromId] && usersOnline[fromId].name) || "Someone") : null;

    if (chatStatus) {
        chatStatus.textContent = isGroup ? `${label} is typing…` : "typing…";
        chatStatus.classList.add("typing-indicator");
    }

    showTypingBubble();

    clearTimeout(typingTimers[fromId]);

    typingTimers[fromId] = setTimeout(() => {

        if (!activeChat || (activeChat.id !== fromId && activeChat.id !== toId)) return;

        if (chatStatus) {
            chatStatus.classList.remove("typing-indicator");
            chatStatus.textContent =
                isGroup
                    ? `${activeChat.memberIds.length} members`
                    : (usersOnline[fromId] ? "Online" : "Offline");
        }

        hideTypingBubble();

    }, 2200);
});


// ---- animated three-dot "typing…" bubble in the message list ----

let typingBubbleRow = null;

function showTypingBubble() {

    if (!messagesEl || typingBubbleRow) return;

    typingBubbleRow = document.createElement("div");
    typingBubbleRow.className = "msg-row theirs typing-row";

    typingBubbleRow.innerHTML = `
        <div class="bubble typing-bubble">
            <span class="typing-dot"></span>
            <span class="typing-dot"></span>
            <span class="typing-dot"></span>
        </div>
    `;

    messagesEl.appendChild(typingBubbleRow);
    messagesEl.scrollTop = messagesEl.scrollHeight;
}

function hideTypingBubble() {

    if (typingBubbleRow && typingBubbleRow.parentNode) {
        typingBubbleRow.parentNode.removeChild(typingBubbleRow);
    }

    typingBubbleRow = null;
}


function sendText() {

    if (!textInput) return;


    const text =
        textInput.value.trim();


    if (!activeChat) {
        return;
    }

    // editing an already-sent message takes over the composer entirely -
    // the text box holds the edited draft rather than a new message
    if (editingMessage) {

        if (!text) return;

        const msg = editingMessage;

        socket.emit("edit-message", {
            toId: activeChat.id,
            messageId: msg.id,
            newText: text
        });

        applyMessageEdited({
            messageId: msg.id,
            fromId: msg.from.id,
            toId: activeChat.id,
            text,
            editedAt: Date.now()
        });

        textInput.value = "";
        clearEditingMessage();

        return;
    }

    // a pending attachment (picked via the attach menu) takes priority -
    // whatever is currently typed becomes its caption
    if (pendingFile) {

        const file = pendingFile;
        const forcedKind = pendingForcedKind;
        const viewOnce = pendingViewOnce && !activeChat.isGroup;
        const replyTo = replyingTo
            ? {
                id: replyingTo.id,
                name: replyingTo.from.id === (me && me.id) ? "You" : replyingTo.from.name,
                preview: messagePreviewText(replyingTo)
            }
            : null;

        clearMediaPreview();

        uploadAndSend(file, forcedKind, { caption: text, viewOnce, replyTo });

        textInput.value = "";
        clearReplyPreview();

        return;

    }

    if (!text) {
        return;
    }

    // only keep mention ids whose "@Name" text is still actually
    // present in the message (covers the user deleting it after
    // picking it from the dropdown)
    const mentions =
        activeChat.isGroup
            ? Array.from(currentMentionIds).filter((id) => {
                const name = (usersOnline[id] && usersOnline[id].name) || (friendProfiles[id] && friendProfiles[id].name);
                return name && text.includes(`@${name}`);
            })
            : [];

    socket.emit(
        "chat-message",
        {
            toId:
                activeChat.id,
            text,
            mentions,
            replyTo: replyingTo
                ? {
                    id: replyingTo.id,
                    name: replyingTo.from.id === (me && me.id) ? "You" : replyingTo.from.name,
                    preview: messagePreviewText(replyingTo)
                }
                : null
        }
    );


    textInput.value =
        "";

    currentMentionIds.clear();
    closeMentionDropdown();
    clearReplyPreview();

}


// ============================================================
// REPLY PREVIEW (composer)
// ============================================================

function messagePreviewText(msg) {

    if (!msg) return "";

    if (msg.deletedForEveryone) return "This message was deleted";
    if (msg.text) return msg.text;

    if (msg.attachment) {

        const kind = msg.attachment.kind;

        if (kind === "image") return "📷 Photo";
        if (kind === "video") return "🎥 Video";
        if (kind === "audio") return "🎤 Voice message";
        if (kind === "gif") return "GIF";
        if (kind === "location") return msg.attachment.live ? "📍 Live location" : "📍 Location";
        if (kind === "contact") return `👤 ${msg.attachment.name || "Contact"}`;
        if (kind === "sticker") return `${msg.attachment.emoji || "🙂"} Sticker`;

        return `📄 ${msg.attachment.name || "Document"}`;
    }

    return "";
}

function startReply(msg) {

    if (editingMessage) clearEditingMessage();

    replyingTo = msg;

    if (!replyPreviewBar) return;

    replyPreviewBar.classList.remove("hidden");

    if (replyPreviewName) {
        replyPreviewName.textContent =
            msg.from.id === (me && me.id) ? "Replying to yourself" : `Replying to ${msg.from.name}`;
    }

    if (replyPreviewText) {
        replyPreviewText.textContent = messagePreviewText(msg);
    }

    if (textInput) textInput.focus();
}

function clearReplyPreview() {

    replyingTo = null;

    if (replyPreviewBar) replyPreviewBar.classList.add("hidden");
}


// ============================================================
// EDIT MESSAGE (composer) - same "edited" pencil/label behaviour
// as WhatsApp, within a 15-minute window of the original send
// ============================================================

function startEditMessage(msg) {

    if (replyingTo) clearReplyPreview();

    editingMessage = msg;

    if (!replyPreviewBar) return;

    replyPreviewBar.classList.remove("hidden");
    replyPreviewBar.classList.add("editing");

    if (replyPreviewName) {
        replyPreviewName.innerHTML = '<i class="fa-solid fa-pen"></i> Edit message';
    }

    if (replyPreviewText) {
        replyPreviewText.textContent = "";
    }

    if (textInput) {
        textInput.value = msg.text || "";
        textInput.focus();
    }
}

function clearEditingMessage() {

    editingMessage = null;

    if (replyPreviewBar) {
        replyPreviewBar.classList.add("hidden");
        replyPreviewBar.classList.remove("editing");
    }

    if (replyPreviewName) {
        replyPreviewName.innerHTML = "";
    }

    if (textInput) textInput.value = "";
}

function canEditMessage(msg) {

    return !!(
        msg &&
        me &&
        msg.from.id === me.id &&
        msg.text &&
        !msg.deletedForEveryone &&
        (Date.now() - msg.at) <= EDIT_MESSAGE_WINDOW_MS
    );
}

function applyMessageEdited({ messageId, fromId, toId, text, editedAt }) {

    if (!me) return;

    const convoKey = isGroupChatId(toId) ? toId : (fromId === me.id ? toId : fromId);
    const found = findMessageInConversation(convoKey, messageId);

    if (found) {
        found.text = text;
        found.edited = true;
        found.editedAt = editedAt;
    }

    if (activeChat && activeChat.id === convoKey) {
        renderMessages();
    }

    renderFriendsList();
    renderGroupsList();
}

socket.on("message-edited", (payload) => {
    applyMessageEdited(payload);
});

if (replyPreviewClose) {
    replyPreviewClose.addEventListener("click", () => {
        if (editingMessage) clearEditingMessage();
        else clearReplyPreview();
    });
}


// ============================================================
// RECEIVE MESSAGE
// ============================================================

socket.on(
    "chat-message",
    (msg) => {

        if (!me) return;


        // a real message just arrived — the "typing…" state it was
        // preceded by is stale now
        if (msg.from.id !== me.id) {
            clearTimeout(typingTimers[msg.from.id]);
            if (activeChat && (activeChat.id === msg.from.id || activeChat.id === msg.toId)) {
                hideTypingBubble();
                if (chatStatus) {
                    chatStatus.classList.remove("typing-indicator");
                }
            }
        }


        const convoKey =
            (msg.from.id === me.id || isGroupChatId(msg.toId))
                ? msg.toId
                : msg.from.id;


        if (
            !conversations[convoKey]
        ) {

            conversations[convoKey] =
                [];

        }


        conversations[convoKey]
            .push(msg);


        // any message that isn't ours gets a notification sound,
        // whether or not that chat happens to be open right now
        if (msg.from.id !== me.id && !isChatMuted(convoKey)) {

            playNotificationSound();
            notifyIncomingMessage(msg, convoKey);

        }


        // incoming message, not from me, and that chat isn't the
        // one currently open — bump the unread badge on their name
        if (
            msg.from.id !== me.id &&
            (
                !activeChat ||
                convoKey !== activeChat.id
            )
        ) {

            unreadCounts[convoKey] =
                (unreadCounts[convoKey] || 0) + 1;

        }

        // new last message / time / badge on the chat list
        renderFriendsList();
        renderGroupsList();


        if (
            activeChat &&
            convoKey === activeChat.id
        ) {

            appendMessage(
                msg
            );

            // this chat is open and a new message just landed in it —
            // count it as read right away
            if (msg.from.id !== me.id) {
                markConversationRead(convoKey);
            }

        }

    }
);


// ============================================================
// CHAT HISTORY (loaded from the server on first open)
// ============================================================

socket.on("chat-history", ({ toId, messages, disappearing, pinnedMessageId, lastRead } = {}) => {

    if (!toId) return;

    historyLoaded.add(toId);

    // a live message may already have arrived and been pushed into
    // conversations[toId] while we were waiting on this response —
    // keep those instead of clobbering them with the (slightly
    // older) saved copy
    if (!conversations[toId] || !conversations[toId].length) {
        conversations[toId] = messages || [];
    } else {
        // messages that arrived while this chat was closed are already
        // here; add the saved earlier ones in front instead of dropping them
        const seen = new Set(conversations[toId].map(m => m.id));
        const older = (messages || []).filter(m => !seen.has(m.id));
        conversations[toId] = [...older, ...conversations[toId]].sort((a, b) => a.at - b.at);
    }

    disappearingSettings[toId] = disappearing || { enabled: false, seconds: 0 };
    lastReadPointers[toId] = lastRead || { mine: null, theirs: null };

    if (pinnedMessageId) pinnedMessages[toId] = pinnedMessageId;
    else delete pinnedMessages[toId];

    // brand-new conversation (nothing saved for it yet) and no
    // disappearing setting has been chosen either way — apply this
    // device's default. An already-established conversation, or one
    // either side already set explicitly, is left alone.
    const defaultSeconds = getDefaultDisappearingSeconds();

    if (
        defaultSeconds > 0 &&
        !(messages && messages.length) &&
        !disappearingSettings[toId].enabled
    ) {

        socket.emit("set-disappearing", { toId, seconds: defaultSeconds });

    }

    if (activeChat && activeChat.id === toId) {

        renderMessages();
        renderPinnedBanner();
        scrollToLastReadPosition(toId);
        updateDisappearingToggleUI(toId);

    }

});

// same idea as "chat-history" above, but for a group conversation
// (one shared history under the group's own id, no per-person
// lastRead/read-receipt tracking)
socket.on("group-history", ({ groupId, messages, disappearing, pinnedMessageId } = {}) => {

    if (!groupId) return;

    historyLoaded.add(groupId);

    if (!conversations[groupId] || !conversations[groupId].length) {
        conversations[groupId] = messages || [];
    } else {
        const seen = new Set(conversations[groupId].map(m => m.id));
        const older = (messages || []).filter(m => !seen.has(m.id));
        conversations[groupId] = [...older, ...conversations[groupId]].sort((a, b) => a.at - b.at);
    }

    disappearingSettings[groupId] = disappearing || { enabled: false, seconds: 0 };

    if (pinnedMessageId) pinnedMessages[groupId] = pinnedMessageId;
    else delete pinnedMessages[groupId];

    if (activeChat && activeChat.id === groupId) {
        renderMessages();
        renderPinnedBanner();
        updateDisappearingToggleUI(groupId);
    }

});

// the other person read up to a given message — currently just
// tracked silently; surfaced here in case a "seen" UI is added later
socket.on("read-receipt", ({ fromId, messageId } = {}) => {

    if (!fromId || !messageId) return;

    if (!lastReadPointers[fromId]) lastReadPointers[fromId] = { mine: null, theirs: null };
    lastReadPointers[fromId].theirs = messageId;

});

// scrolls to the divider marking where this user last left off in a
// conversation ("where you reached"), instead of always jumping to
// the newest message; falls back to the bottom if there's nothing
// unread or nothing saved yet
function scrollToLastReadPosition(id) {

    if (!messagesEl) return;

    const pointer = lastReadPointers[id];
    const lastReadId = pointer && pointer.mine;

    let target = null;

    if (lastReadId) {

        target =
            messagesEl.querySelector(
                `[data-message-id="${lastReadId}"]`
            );

    }

    if (target && target.nextElementSibling) {

        // there's unread content after where we last reached — show a
        // divider right after the last-read message and land on it
        const divider = document.createElement("div");
        divider.className = "unread-divider";
        divider.textContent = "New messages";
        target.after(divider);

        divider.scrollIntoView({ block: "center" });

    } else {

        messagesEl.scrollTop = messagesEl.scrollHeight;

    }

    // give the person a moment to actually see it, then mark the
    // newest message as read so "where you reached" moves forward
    clearTimeout(scrollToLastReadPosition._markTimer);
    scrollToLastReadPosition._markTimer = setTimeout(
        () => markConversationRead(id),
        1200
    );

}

function markConversationRead(id) {

    const list = conversations[id];

    if (!list || !list.length) return;

    const newest = list[list.length - 1];

    if (!newest || !newest.id) return;

    if (!lastReadPointers[id]) lastReadPointers[id] = { mine: null, theirs: null };

    if (lastReadPointers[id].mine === newest.id) return; // already up to date

    lastReadPointers[id].mine = newest.id;

    socket.emit("mark-read", { toId: id, messageId: newest.id });

}


// ============================================================
// RENDER MESSAGES
// ============================================================

function renderMessages() {

    if (!messagesEl) return;


    messagesEl.innerHTML =
        "";

    typingBubbleRow = null;


    if (
        !activeChat
    ) {
        return;
    }


    const list =
        conversations[
            activeChat.id
        ] || [];


    list.forEach(
        appendMessage
    );

}


// ============================================================
// APPEND MESSAGE
// ============================================================

function resolveNameForId(id) {
    if (me && id === me.id) return me.name;
    if (usersOnline[id]) return usersOnline[id].name;
    if (friendProfiles[id]) return friendProfiles[id].name;
    return null;
}

function messageMentionsMe(msg) {

    if (!me) return false;

    if (Array.isArray(msg.mentions) && msg.mentions.includes(me.id)) return true;

    return !!(msg.text && /@(everyone|all)\b/i.test(msg.text));
}

// ------------------------------------------------------------
// INLINE TEXT FORMATTING (WhatsApp-style *bold*, _italic_,
// ~strikethrough~, ```monospace```) — parsed into real elements,
// never via innerHTML, so it's exactly as safe as plain text.
// ------------------------------------------------------------

// Matches a run wrapped in one of the four marker styles. WhatsApp's
// own rule (delimiter must hug its text, not be surrounded by
// whitespace on the inside) is approximated here: no leading/trailing
// space just inside the markers, and markers can't span blank lines.
const FORMATTING_RE =
    /```([^`\n]+)```|\*([^\s*][^*\n]*[^\s*]|[^\s*])\*|_([^\s_][^_\n]*[^\s_]|[^\s_])_|~([^\s~][^~\n]*[^\s~]|[^\s~])~/g;

// Appends `text` into `container` as a mix of plain text nodes and
// formatted (<b>/<i>/<s>/<code>) elements. Safe against HTML injection
// because every piece of text is set via textContent, never innerHTML.
function appendFormattedText(container, text) {

    if (!text) return;

    FORMATTING_RE.lastIndex = 0;

    let lastIndex = 0;
    let match;

    while ((match = FORMATTING_RE.exec(text))) {

        if (match.index > lastIndex) {
            container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
        }

        let tag = "span";
        let inner = "";

        if (match[1] !== undefined) { tag = "code"; inner = match[1]; }
        else if (match[2] !== undefined) { tag = "b"; inner = match[2]; }
        else if (match[3] !== undefined) { tag = "i"; inner = match[3]; }
        else if (match[4] !== undefined) { tag = "s"; inner = match[4]; }

        const el = document.createElement(tag);
        if (tag === "code") el.className = "msg-inline-code";
        el.textContent = inner;
        container.appendChild(el);

        lastIndex = match.index + match[0].length;
    }

    if (lastIndex < text.length) {
        container.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
}

// highlights "@Name" (for anyone in msg.mentions) and "@everyone"/"@all"
// inside a message, and renders *bold*/_italic_/~strike~/```mono```
// formatting — without ever using innerHTML on the raw text
function renderMessageTextWithMentions(textSpan, msg) {

    const text = msg.text;
    const mentionIds = Array.isArray(msg.mentions) ? msg.mentions : [];

    const patterns = [];

    mentionIds.forEach((id) => {
        const name = resolveNameForId(id);
        if (name) patterns.push("@" + name);
    });

    if (activeChat && activeChat.isGroup) {
        patterns.push("@everyone", "@all");
    }

    if (!patterns.length) {
        appendFormattedText(textSpan, text);
        return;
    }

    // longest patterns first so "@everyone" isn't shadowed by a
    // shorter overlapping match
    const uniquePatterns =
        Array.from(new Set(patterns)).sort((a, b) => b.length - a.length);

    const escapedPatterns =
        uniquePatterns.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

    const re = new RegExp(`(${escapedPatterns.join("|")})(?![\\w])`, "gi");

    let lastIndex = 0;
    let match;

    while ((match = re.exec(text))) {

        if (match.index > lastIndex) {
            appendFormattedText(textSpan, text.slice(lastIndex, match.index));
        }

        const tag = document.createElement("span");
        tag.className = "mention-tag";

        const lower = match[0].toLowerCase();
        if (
            (me && lower === ("@" + me.name).toLowerCase()) ||
            lower === "@everyone" ||
            lower === "@all"
        ) {
            tag.classList.add("mention-tag-me");
        }

        tag.textContent = match[0];
        textSpan.appendChild(tag);

        lastIndex = match.index + match[0].length;
    }

    if (lastIndex < text.length) {
        appendFormattedText(textSpan, text.slice(lastIndex));
    }
}


function appendMessage(
    msg
) {

    if (
        !messagesEl ||
        !me
    ) {
        return;
    }


    const mine =
        msg.from.id === me.id;


    const row =
        document.createElement(
            "div"
        );


    row.className =
        `msg-row ${
            mine
                ? "mine"
                : "theirs"
        }`;

    row.dataset.messageId = msg.id || "";


    const bubble =
        document.createElement(
            "div"
        );


    bubble.className =
        msg.attachment &&
        msg.attachment.kind === "sticker"
            ? "bubble bubble-sticker"
            : "bubble";


    if (msg.deletedForEveryone) {

        bubble.classList.add("bubble-deleted");

        const del = document.createElement("span");
        del.className = "deleted-msg";
        del.innerHTML = '<i class="fa-solid fa-ban"></i> This message was deleted';
        bubble.appendChild(del);

    } else {

        if (msg.forwarded) {

            const fwd = document.createElement("div");
            fwd.className = "forwarded-label";
            fwd.innerHTML = '<i class="fa-solid fa-share"></i> Forwarded';
            bubble.appendChild(fwd);

        }

        if (msg.replyTo) {

            const quote = document.createElement("div");
            quote.className = "quoted-reply";

            const qName = document.createElement("div");
            qName.className = "quoted-reply-name";
            qName.textContent = msg.replyTo.name || "";

            const qText = document.createElement("div");
            qText.className = "quoted-reply-text";
            qText.textContent = msg.replyTo.preview || "";

            quote.appendChild(qName);
            quote.appendChild(qText);

            quote.addEventListener("click", (e) => {
                e.stopPropagation();
                jumpToMessage(msg.replyTo.id);
            });

            bubble.appendChild(quote);

        }

        if (msg.text) {

            const textSpan = document.createElement("span");
            textSpan.className = "msg-text";

            renderMessageTextWithMentions(textSpan, msg);

            twemojify(textSpan);

            bubble.appendChild(textSpan);

        }

        if (activeChat && activeChat.isGroup && me && messageMentionsMe(msg)) {
            bubble.classList.add("bubble-mentioned");
        }


        if (msg.attachment) {

            bubble.appendChild(
                msg.viewOnce || msg.attachment.viewOnce
                    ? buildViewOnceEl(msg.attachment.kind, mine, !!msg.viewOnceOpened, msg.id)
                    : (msg.attachment.kind === "location" && msg.attachment.live && msg.attachment.liveId)
                        ? renderLiveLocationCard(msg, mine)
                        : renderAttachment(
                            msg.attachment
                        )
            );

        }
    }

    if (msg.starred) {

        const starBadge = document.createElement("span");
        starBadge.className = "bubble-star-badge";
        starBadge.title = "Starred";
        starBadge.innerHTML = '<i class="fa-solid fa-star"></i>';
        bubble.appendChild(starBadge);

    }


    const meta =
        document.createElement(
            "div"
        );


    meta.className =
        "msg-meta";


    meta.textContent =
        `${
            mine
                ? "You"
                : msg.from.name
        }${
            msg.edited ? " · Edited" : ""
        } · ${
            formatTime(msg.at)
        }`;


    if (!msg.deletedForEveryone) {

        bubble.appendChild(makeMessageActionsBtn(msg, row));

        attachLongPress(bubble, (e) => {
            openMessageActionSheet(msg, row);
        });

    }

    row.appendChild(
        bubble
    );

    if (!msg.deletedForEveryone) {
        row.appendChild(renderReactionsRow(msg));
    }

    row.appendChild(
        meta
    );

    if (
        activeChat &&
        pinnedMessages[activeChat.id] === msg.id
    ) {
        row.classList.add("is-pinned");
    }


    messagesEl.appendChild(
        row
    );


    messagesEl.scrollTop =
        messagesEl.scrollHeight;

}


function jumpToMessage(messageId) {

    if (!messagesEl || !messageId) return;

    const target = messagesEl.querySelector(
        `.msg-row[data-message-id="${messageId}"]`
    );

    if (!target) return;

    target.scrollIntoView({ behavior: "smooth", block: "center" });

    target.classList.add("flash-highlight");

    setTimeout(() => target.classList.remove("flash-highlight"), 1000);

}


// ============================================================
// MESSAGE ACTIONS (delete for me / delete for everyone)
// ============================================================

function findMessageInConversation(convoKey, messageId) {

    const list = conversations[convoKey] || [];
    return list.find((m) => m.id === messageId);
}

function makeMessageActionsBtn(msg, row) {

    // small "..." button, shown on hover (desktop) — opens the same
    // WhatsApp-style action sheet as a long-press does, so both
    // mouse and touch users reach the full set of options
    const wrap = document.createElement("div");
    wrap.className = "msg-actions";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "msg-actions-btn";
    btn.title = "Message options";
    btn.innerHTML = '<i class="fa-solid fa-chevron-down"></i>';

    btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openMessageActionSheet(msg, row);
    });

    wrap.appendChild(btn);

    return wrap;
}

function closeAllMessageMenus() {
    closeMessageActionSheet();
}


// ============================================================
// LONG PRESS (touch) / RIGHT-CLICK (desktop) → action sheet
// ============================================================

function attachLongPress(el, onLongPress) {

    let timer = null;
    let startX = 0;
    let startY = 0;
    let firedByLongPress = false;

    const clear = () => {
        clearTimeout(timer);
        timer = null;
    };

    const start = (e) => {

        const point = e.touches ? e.touches[0] : e;
        startX = point.clientX;
        startY = point.clientY;
        firedByLongPress = false;

        clear();
        timer = setTimeout(() => {
            firedByLongPress = true;
            if (navigator.vibrate) navigator.vibrate(15);
            onLongPress(e);
        }, 450);
    };

    const move = (e) => {

        if (!timer) return;

        const point = e.touches ? e.touches[0] : e;

        if (
            Math.abs(point.clientX - startX) > 10 ||
            Math.abs(point.clientY - startY) > 10
        ) {
            clear();
        }
    };

    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("touchmove", move, { passive: true });
    el.addEventListener("touchend", clear);
    el.addEventListener("touchcancel", clear);

    el.addEventListener("mousedown", start);
    el.addEventListener("mousemove", move);
    el.addEventListener("mouseup", clear);
    el.addEventListener("mouseleave", clear);

    // right-click (desktop) jumps straight to the sheet too
    el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        clear();
        onLongPress(e);
    });

    // a normal click that followed a fired long-press shouldn't also
    // trigger whatever the click would otherwise do
    el.addEventListener("click", (e) => {
        if (firedByLongPress) {
            e.stopPropagation();
            firedByLongPress = false;
        }
    });
}


// ============================================================
// MESSAGE ACTION SHEET (reactions + reply/forward/pin/copy/
// share/delete) — WhatsApp-style, opened by long-press or by
// tapping the "..." button on a message
// ============================================================

const QUICK_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

let openActionSheetEl = null;

function closeMessageActionSheet() {

    if (openActionSheetEl && openActionSheetEl.parentNode) {
        openActionSheetEl.parentNode.removeChild(openActionSheetEl);
    }

    openActionSheetEl = null;
}

function openMessageActionSheet(msg, row) {

    closeMessageActionSheet();

    const mine = me && msg.from.id === me.id;
    const convoKey = activeChat && activeChat.id;

    const overlay = document.createElement("div");
    overlay.className = "msg-sheet-overlay";

    const backdrop = document.createElement("div");
    backdrop.className = "msg-sheet-backdrop";
    backdrop.addEventListener("click", closeMessageActionSheet);

    const sheet = document.createElement("div");
    sheet.className = "msg-sheet";

    // ---- quick reactions ----
    const reactions = document.createElement("div");
    reactions.className = "msg-sheet-reactions";

    QUICK_REACTIONS.forEach((emoji) => {

        const rBtn = document.createElement("button");
        rBtn.type = "button";
        rBtn.className = "msg-sheet-reaction";

        const already =
            msg.reactions &&
            msg.reactions[emoji] &&
            me &&
            msg.reactions[emoji].includes(me.id);

        if (already) rBtn.classList.add("active");

        rBtn.textContent = emoji;

        rBtn.addEventListener("click", () => {
            toggleReaction(msg, emoji);
            closeMessageActionSheet();
        });

        reactions.appendChild(rBtn);
    });

    // ---- preview of the message being acted on ----
    const preview = document.createElement("div");
    preview.className = "msg-sheet-preview";
    preview.textContent = messagePreviewText(msg);

    // ---- action list ----
    const actions = document.createElement("div");
    actions.className = "msg-sheet-actions";

    const addAction = (icon, label, onClick, danger) => {

        const b = document.createElement("button");
        b.type = "button";
        if (danger) b.className = "danger";
        b.innerHTML = `<i class="fa-solid ${icon}"></i> ${label}`;
        b.addEventListener("click", () => {
            onClick();
            closeMessageActionSheet();
        });

        actions.appendChild(b);
    };

    if (!msg.deletedForEveryone) {

        addAction("fa-reply", "Reply", () => startReply(msg));

        if (canEditMessage(msg)) {
            addAction("fa-pen", "Edit", () => startEditMessage(msg));
        }

        addAction("fa-share", "Forward", () => openForwardPicker(msg));

        const alreadyStarred = !!msg.starred;
        addAction(
            "fa-star",
            alreadyStarred ? "Unstar" : "Star",
            () => toggleStarMessage(msg)
        );

        const isPinned = convoKey && pinnedMessages[convoKey] === msg.id;
        addAction(
            "fa-thumbtack",
            isPinned ? "Unpin" : "Pin",
            () => setPinnedMessage(msg, !isPinned)
        );

        if (msg.text) {
            addAction("fa-copy", "Copy", () => {
                if (navigator.clipboard) navigator.clipboard.writeText(msg.text).catch(() => {});
            });
        }

        if (
            msg.attachment &&
            !["image", "video", "audio", "gif", "sticker"].includes(msg.attachment.kind)
        ) {
            addAction("fa-share-nodes", "Share", () => shareAttachment(msg.attachment));
        }
    }

    addAction("fa-trash", "Delete for me", () => deleteMessageForMe(msg, row));

    if (mine && !msg.deletedForEveryone) {
        addAction("fa-trash", "Delete for everyone", () => deleteMessageForEveryone(msg), true);
    }

    sheet.appendChild(reactions);
    sheet.appendChild(preview);
    sheet.appendChild(actions);

    overlay.appendChild(backdrop);
    overlay.appendChild(sheet);

    document.body.appendChild(overlay);
    openActionSheetEl = overlay;
}

function deleteMessageForMe(msg, row) {

    if (!activeChat) return;

    const list = conversations[activeChat.id] || [];
    const idx = list.findIndex((m) => m.id === msg.id);
    if (idx !== -1) list.splice(idx, 1);

    if (row && row.parentNode) row.parentNode.removeChild(row);
}

function deleteMessageForEveryone(msg) {

    if (!activeChat) return;

    socket.emit("delete-message", {
        toId: activeChat.id,
        messageId: msg.id
    });

    applyMessageDeleted({
        messageId: msg.id,
        fromId: msg.from.id,
        toId: activeChat.id
    });
}

function applyMessageDeleted({ messageId, fromId, toId }) {

    if (!me) return;

    const convoKey = fromId === me.id ? toId : fromId;
    const found = findMessageInConversation(convoKey, messageId);

    if (found) {
        found.deletedForEveryone = true;
        found.text = null;
        found.attachment = null;
    }

    if (activeChat && activeChat.id === convoKey) {
        renderMessages();
    }

    renderFriendsList();
    renderGroupsList();
}

socket.on("message-deleted", (payload) => {
    applyMessageDeleted(payload);
});


// ============================================================
// STARRED MESSAGES
// ============================================================

function toggleStarMessage(msg) {

    if (!activeChat) return;

    const nextStarred = !msg.starred;

    socket.emit("star-message", {
        toId: activeChat.id,
        messageId: msg.id,
        starred: nextStarred
    });

    msg.starred = nextStarred;
    renderMessages();
}

socket.on("message-starred", ({ toId, messageId, starred }) => {

    if (!activeChat || activeChat.id !== toId) return;

    const found = findMessageInConversation(activeChat.id, messageId);
    if (found) {
        found.starred = starred;
        renderMessages();
    }
});


// ============================================================
// REACTIONS
// ============================================================

function renderReactionsRow(msg) {

    const wrap = document.createElement("div");
    wrap.className = "msg-reactions-row";

    if (!msg.reactions) return wrap;

    Object.keys(msg.reactions).forEach((emoji) => {

        const users = msg.reactions[emoji];

        if (!users || !users.length) return;

        const pill = document.createElement("button");
        pill.type = "button";
        pill.className = "msg-reaction-pill";

        const mine = me && users.includes(me.id);
        if (mine) pill.classList.add("mine-reacted");

        pill.textContent = users.length > 1 ? `${emoji} ${users.length}` : emoji;

        pill.addEventListener("click", (e) => {
            e.stopPropagation();
            toggleReaction(msg, emoji);
        });

        wrap.appendChild(pill);
    });

    return wrap;
}

function toggleReaction(msg, emoji) {

    if (!activeChat || !me) return;

    const already =
        msg.reactions &&
        msg.reactions[emoji] &&
        msg.reactions[emoji].includes(me.id);

    socket.emit("react-message", {
        toId: activeChat.id,
        messageId: msg.id,
        emoji,
        remove: !!already
    });

    applyMessageReaction({
        messageId: msg.id,
        emoji,
        remove: !!already,
        fromId: me.id,
        toId: activeChat.id
    });
}

function applyMessageReaction({ messageId, emoji, remove, fromId, toId }) {

    if (!me) return;

    // for a group, every reaction lives under the group's own id no
    // matter who reacted; only a 1:1 chat needs the "which side of
    // the pair am I" resolution
    const convoKey = isGroupChatId(toId) ? toId : (fromId === me.id ? toId : fromId);
    const found = findMessageInConversation(convoKey, messageId);

    if (!found) return;

    if (!found.reactions) found.reactions = {};
    if (!found.reactions[emoji]) found.reactions[emoji] = [];

    const idx = found.reactions[emoji].indexOf(fromId);

    if (remove) {
        if (idx !== -1) found.reactions[emoji].splice(idx, 1);
        if (!found.reactions[emoji].length) delete found.reactions[emoji];
    } else if (idx === -1) {
        found.reactions[emoji].push(fromId);
    }

    if (activeChat && activeChat.id === convoKey) {
        renderMessages();
    }
}

socket.on("message-reaction", (payload) => {
    applyMessageReaction(payload);
});


// ============================================================
// PIN MESSAGE
// ============================================================

function setPinnedMessage(msg, pinned) {

    if (!activeChat) return;

    socket.emit("pin-message", {
        toId: activeChat.id,
        messageId: pinned ? msg.id : null
    });

    applyPinnedMessage({
        messageId: pinned ? msg.id : null,
        fromId: me.id,
        toId: activeChat.id
    });
}

function applyPinnedMessage({ messageId, fromId, toId }) {

    if (!me) return;

    const convoKey = isGroupChatId(toId) ? toId : (fromId === me.id ? toId : fromId);

    if (messageId) {
        pinnedMessages[convoKey] = messageId;
    } else {
        delete pinnedMessages[convoKey];
    }

    if (activeChat && activeChat.id === convoKey) {
        renderPinnedBanner();
        renderMessages();
    }
}

function renderPinnedBanner() {

    if (!pinnedBanner || !pinnedBannerText) return;

    if (!activeChat || !pinnedMessages[activeChat.id]) {
        pinnedBanner.classList.add("hidden");
        return;
    }

    const found = findMessageInConversation(activeChat.id, pinnedMessages[activeChat.id]);

    if (!found) {
        pinnedBanner.classList.add("hidden");
        return;
    }

    pinnedBannerText.textContent = messagePreviewText(found);
    pinnedBanner.classList.remove("hidden");
}

if (pinnedBanner) {

    pinnedBanner.addEventListener("click", (e) => {

        if (e.target.closest(".pinned-banner-close")) return;
        if (!activeChat) return;

        const id = pinnedMessages[activeChat.id];
        if (id) jumpToMessage(id);
    });
}

if (pinnedBannerClose) {

    pinnedBannerClose.addEventListener("click", (e) => {

        e.stopPropagation();

        if (!activeChat) return;

        const id = pinnedMessages[activeChat.id];
        const found = id && findMessageInConversation(activeChat.id, id);

        if (found) setPinnedMessage(found, false);
    });
}

socket.on("message-pinned", (payload) => {
    applyPinnedMessage(payload);
});


// ============================================================
// FORWARD MESSAGE
// ============================================================

function openForwardPicker(msg) {

    const overlay = document.createElement("div");
    overlay.className = "forward-modal-overlay";

    const backdrop = document.createElement("div");
    backdrop.className = "forward-modal-backdrop";
    backdrop.addEventListener("click", () => overlay.remove());

    const modal = document.createElement("div");
    modal.className = "forward-modal";

    const header = document.createElement("div");
    header.className = "forward-modal-header";
    header.innerHTML = `<h2>Forward message</h2>`;

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "forward-modal-close";
    closeBtn.innerHTML = '<i class="fa-solid fa-xmark"></i>';
    closeBtn.addEventListener("click", () => overlay.remove());
    header.appendChild(closeBtn);

    const preview = document.createElement("div");
    preview.className = "forward-modal-preview";
    preview.textContent = messagePreviewText(msg);

    const list = document.createElement("div");
    list.className = "forward-modal-list";

    const friends = [...friendIds].map(
        (id) => usersOnline[id] || { id, name: "Friend" }
    );

    if (!friends.length) {

        const empty = document.createElement("div");
        empty.className = "forward-modal-empty";
        empty.textContent = "You don't have any friends to forward to yet.";
        list.appendChild(empty);

    } else {

        friends.forEach((friend) => {

            const item = document.createElement("button");
            item.type = "button";
            item.className = "forward-friend-item";

            item.innerHTML = `
                <span class="forward-friend-avatar">${
                    (friend.name || "?").charAt(0).toUpperCase()
                }</span>
                <span class="forward-friend-name">${escapeHtml(friend.name || "Friend")}</span>
            `;

            item.addEventListener("click", () => {
                forwardMessageTo(msg, friend.id);
                overlay.remove();
            });

            list.appendChild(item);
        });
    }

    modal.appendChild(header);
    modal.appendChild(preview);
    modal.appendChild(list);

    overlay.appendChild(backdrop);
    overlay.appendChild(modal);

    document.body.appendChild(overlay);
}

function forwardMessageTo(msg, toId) {

    if (!toId) return;

    socket.emit("chat-message", {
        toId,
        text: msg.text || null,
        attachment: msg.attachment || null,
        forwarded: true
    });

    // if we're forwarding into the chat we already have open, the
    // server's echo back to us will render it there naturally; if
    // it's a different chat, bump the unread count so it's noticed
    if (!activeChat || activeChat.id !== toId) {
        unreadCounts[toId] = (unreadCounts[toId] || 0) + 1;
        renderFriendsList();
    }
}


// ============================================================
// SHARE (document/file attachments)
// ============================================================

function shareAttachment(att) {

    const absoluteUrl = new URL(att.url, window.location.href).href;

    if (navigator.share) {

        navigator.share({
            title: att.name || "Shared file",
            url: absoluteUrl
        }).catch(() => {});

    } else if (navigator.clipboard) {

        navigator.clipboard.writeText(absoluteUrl).catch(() => {});
    }
}


// ============================================================
// EMOJI RENDERING
// (intentionally left as plain Unicode text so every emoji renders
// through the device's own native emoji font/keyboard, instead of
// being swapped for icons from a third-party set that may not cover
// every codepoint used here)
// ============================================================

function twemojify(el) {
    // no-op: emoji are left as-is, rendered by the device's native font
}


// ============================================================
// SYSTEM MESSAGE
// ============================================================

function appendSystemMessage(
    text
) {

    if (!messagesEl) return;


    const row =
        document.createElement(
            "div"
        );


    row.className =
        "msg-row system";


    row.innerHTML = `
        <div class="bubble">
            ${escapeHtml(text)}
        </div>
    `;


    messagesEl.appendChild(
        row
    );


    messagesEl.scrollTop =
        messagesEl.scrollHeight;

}


// ============================================================
// ATTACHMENTS
// ============================================================


// ============================================================
// RICH ATTACHMENTS: photos / videos / GIFs sized like WhatsApp,
// location cards, contact cards
// ============================================================

function openMediaLightbox(url, alt) {

    const overlay = document.createElement("div");
    overlay.className = "media-lightbox";

    const img = document.createElement("img");
    img.src = url;
    img.alt = alt || "";

    const close = document.createElement("button");
    close.type = "button";
    close.className = "media-lightbox-close";
    close.setAttribute("aria-label", "Close");
    close.innerHTML = '<i class="fa-solid fa-xmark"></i>';

    const dismiss = () => {
        overlay.remove();
        document.removeEventListener("keydown", onKey);
    };
    const onKey = (e) => { if (e.key === "Escape") dismiss(); };

    overlay.addEventListener("click", (e) => { if (e.target !== img) dismiss(); });
    close.addEventListener("click", dismiss);
    document.addEventListener("keydown", onKey);

    overlay.appendChild(img);
    overlay.appendChild(close);
    document.body.appendChild(overlay);
}

function mediaUnavailable(label) {
    const box = document.createElement("div");
    box.className = "media-unavailable";
    box.innerHTML = '<i class="fa-regular fa-circle-xmark"></i> ' + escapeHtml(label);
    return box;
}

// OpenStreetMap tile mosaic centred on a point - no API key needed.
// Builds a 3x3 grid of 256px tiles and offsets it so lat/lng sits in
// the middle of the card.
function buildStaticMap(lat, lng, width, height) {

    const zoom = 15;
    const n = Math.pow(2, zoom);
    const latRad = lat * Math.PI / 180;

    const xt = (lng + 180) / 360 * n;
    const yt = (1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2 * n;

    const tx = Math.floor(xt);
    const ty = Math.floor(yt);

    const map = document.createElement("div");
    map.className = "location-map";
    map.style.width = width + "px";
    map.style.height = height + "px";

    const grid = document.createElement("div");
    grid.className = "location-map-grid";
    // calc(50% ...) keeps the point centred even if the card shrinks on a narrow phone
    grid.style.left = `calc(50% - ${256 + (xt - tx) * 256}px)`;
    grid.style.top = `calc(50% - ${256 + (yt - ty) * 256}px)`;

    for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {

            const x = ((tx + dx) % n + n) % n;
            const y = ty + dy;
            if (y < 0 || y >= n) continue;

            const tile = document.createElement("img");
            tile.className = "location-tile";
            tile.alt = "";
            tile.loading = "lazy";
            tile.draggable = false;
            tile.style.left = ((dx + 1) * 256) + "px";
            tile.style.top = ((dy + 1) * 256) + "px";
            tile.src = `https://tile.openstreetmap.org/${zoom}/${x}/${y}.png`;
            grid.appendChild(tile);
        }
    }

    const pin = document.createElement("div");
    pin.className = "location-pin";
    pin.innerHTML = '<i class="fa-solid fa-location-dot"></i>';

    map.appendChild(grid);
    map.appendChild(pin);

    return map;
}

function renderLocationCard(att) {

    const lat = Number(att.lat);
    const lng = Number(att.lng);

    if (!isFinite(lat) || !isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        return mediaUnavailable("Location unavailable");
    }

    const link = document.createElement("a");
    link.className = "location-card";
    link.href = `https://www.google.com/maps?q=${lat},${lng}`;
    link.target = "_blank";
    link.rel = "noopener noreferrer";

    link.appendChild(buildStaticMap(lat, lng, 260, 150));

    const info = document.createElement("div");
    info.className = "location-info";

    const acc = Number(att.accuracy);
    const accText = isFinite(acc) && acc > 0 ? ` · ±${Math.round(acc)} m` : "";

    info.innerHTML =
        '<strong><i class="fa-solid fa-location-dot"></i> Location</strong>' +
        `<span>${lat.toFixed(5)}, ${lng.toFixed(5)}${accText}</span>` +
        '<span class="location-open">Tap to open in Maps</span>';

    link.appendChild(info);

    return link;
}

function buildVCard(name, phone) {

    const esc = (v) => String(v).replace(/[\\;,]/g, (m) => "\\" + m).replace(/\r?\n/g, " ");

    return [
        "BEGIN:VCARD",
        "VERSION:3.0",
        `FN:${esc(name)}`,
        `N:${esc(name)};;;;`,
        phone ? `TEL;TYPE=CELL:${String(phone).replace(/[^\d+]/g, "")}` : "",
        "END:VCARD"
    ].filter(Boolean).join("\r\n");
}

function downloadVCard(name, phone) {

    const blob = new Blob([buildVCard(name, phone)], { type: "text/vcard" });
    const url = URL.createObjectURL(blob);

    const a = document.createElement("a");
    a.href = url;
    a.download = (name || "contact").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "_") + ".vcf";

    document.body.appendChild(a);
    a.click();
    a.remove();

    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function renderContactCard(att) {

    const name = String(att.name || "Contact").slice(0, 80);
    const phone = String(att.phone || "").trim().slice(0, 30);
    const dialable = phone.replace(/[^\d+]/g, "");

    const card = document.createElement("div");
    card.className = "contact-card";

    const top = document.createElement("div");
    top.className = "contact-card-top";

    const avatar = document.createElement("div");
    avatar.className = "contact-card-avatar";
    avatar.textContent = (name.trim()[0] || "?").toUpperCase();

    const text = document.createElement("div");
    text.className = "contact-card-text";

    const nameEl = document.createElement("strong");
    nameEl.textContent = name;
    text.appendChild(nameEl);

    const phoneEl = document.createElement("span");
    phoneEl.textContent = phone ? (formatPhoneDisplay(phone) || phone) : "No number available";
    text.appendChild(phoneEl);

    top.appendChild(avatar);
    top.appendChild(text);
    card.appendChild(top);

    const actions = document.createElement("div");
    actions.className = "contact-card-actions";

    const isInApp =
        att.contactId &&
        (!me || att.contactId !== me.id) &&
        (friendProfiles[att.contactId] || usersOnline[att.contactId]);

    if (isInApp) {
        const msgBtn = document.createElement("button");
        msgBtn.type = "button";
        msgBtn.textContent = "Message";
        msgBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            openChat(att.contactId, name);
        });
        actions.appendChild(msgBtn);
    }

    if (dialable) {
        const callLink = document.createElement("a");
        callLink.href = "tel:" + dialable;
        callLink.textContent = "Call";
        actions.appendChild(callLink);

        const saveBtn = document.createElement("button");
        saveBtn.type = "button";
        saveBtn.textContent = "Save";
        saveBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            downloadVCard(name, phone);
        });
        actions.appendChild(saveBtn);
    }

    if (actions.children.length) card.appendChild(actions);

    return card;
}

// ============================================================
// LIVE LOCATION (WhatsApp-style, one-to-one chats)
// - "Share live location" sends your position every few seconds
// - the other person sees you moving on the map, and can choose to
//   share theirs back so you both appear on one map
// - the page has to stay open while sharing (it's a website, not a
//   native app), so the screen is kept awake where the browser allows
// ============================================================

const LIVE_SEND_MIN_MS = 4000;     // never send more often than this
const LIVE_SEND_MAX_MS = 20000;    // send at least this often, even when still
const LIVE_MIN_MOVE_M = 8;         // movement that counts as "moved"

const liveTracks = {};    // liveId -> { liveId, messageId, ownerId, ownerName, chatId, lat, lng, accuracy, at, until, ended }
const myLiveWatches = {}; // liveId -> { watchId, endTimer, lastSentAt, lastLat, lastLng, until }
const liveCards = {};     // liveId -> Set of rendered chat cards
let liveWakeLock = null;
let liveViewer = null;

function haversineMeters(a, b) {

    const R = 6371000;
    const toRad = (d) => d * Math.PI / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);

    const h =
        Math.sin(dLat / 2) ** 2 +
        Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;

    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

function formatDistance(m) {
    return m < 1000 ? `${Math.max(1, Math.round(m))} m` : `${(m / 1000).toFixed(1)} km`;
}

function formatAgo(ts) {

    if (!ts) return "a while ago";

    const s = Math.max(0, Math.round((Date.now() - ts) / 1000));

    if (s < 10) return "just now";
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;

    return `${Math.floor(s / 3600)} h ago`;
}

function formatTimeLeft(until) {

    const m = Math.max(0, Math.round((until - Date.now()) / 60000));

    if (m < 1) return "in under a minute";
    if (m < 60) return `in ${m} min`;

    const h = Math.floor(m / 60);
    return `in ${h} h ${m % 60} min`;
}

function isLiveActive(track) {
    return !!track && !track.ended && track.until > Date.now();
}

function hasMyActiveShare(chatId) {

    return Object.values(liveTracks).some(t =>
        me && t.ownerId === me.id && t.chatId === chatId && isLiveActive(t)
    );
}

function locationErrorText(err) {

    if (err && err.code === 1) {
        return "Location permission is blocked. Allow location for this site in your browser settings, then try again.";
    }

    if (err && err.code === 3) {
        return "Finding your location took too long. Move to an open area and try again.";
    }

    return "Couldn't get your location. Check that GPS/location is switched on.";
}

// remembers (or refreshes) what we know about one live share
function registerLiveTrack(msg) {

    const a = msg.attachment;
    let track = liveTracks[a.liveId];

    if (!track) {
        track = liveTracks[a.liveId] = {
            liveId: a.liveId,
            messageId: msg.id,
            ownerId: msg.from.id,
            ownerName: msg.from.name,
            chatId: msg.from.id === (me && me.id) ? msg.toId : msg.from.id,
            at: 0
        };
    }

    track.until = a.until;
    track.ended = track.ended || !!a.ended;

    const incomingAt = a.updatedAt || 0;

    if (track.lat == null || incomingAt >= (track.at || 0)) {
        track.lat = Number(a.lat);
        track.lng = Number(a.lng);
        track.accuracy = a.accuracy;
        track.at = incomingAt || track.at || Date.now();
    }

    return track;
}

// ---------- chat card ----------

function refreshLiveCard(entry, track) {

    if (track.lat == null) return;

    const active = isLiveActive(track);
    const mapKey = `${track.lat.toFixed(5)},${track.lng.toFixed(5)}`;

    if (entry.mapKey !== mapKey) {
        entry.mapKey = mapKey;
        entry.mapHolder.replaceChildren(buildStaticMap(track.lat, track.lng, 260, 150));
    }

    entry.info.innerHTML =
        `<strong><span class="live-dot${active ? "" : " off"}"></span> Live location</strong>` +
        `<span>${active ? "Updated " + formatAgo(track.at) : "Live location ended"}</span>` +
        (active ? `<span class="location-open">Ends ${formatTimeLeft(track.until)}</span>` : "");

    entry.actions.replaceChildren();

    if (!active) return;

    if (entry.mine) {

        const stop = document.createElement("button");
        stop.type = "button";
        stop.textContent = "Stop sharing";
        stop.addEventListener("click", (e) => {
            e.stopPropagation();
            stopLiveShare(track.liveId);
        });
        entry.actions.appendChild(stop);

    } else if (!hasMyActiveShare(track.chatId)) {

        const back = document.createElement("button");
        back.type = "button";
        back.textContent = "Share my location too";
        back.addEventListener("click", (e) => {
            e.stopPropagation();
            openShareLocationModal();
        });
        entry.actions.appendChild(back);
    }
}

function renderLiveLocationCard(msg, mine) {

    const track = registerLiveTrack(msg);

    const card = document.createElement("div");
    card.className = "location-card live-location-card";

    const mapHolder = document.createElement("div");
    const info = document.createElement("div");
    info.className = "location-info";
    const actions = document.createElement("div");
    actions.className = "live-actions";

    card.appendChild(mapHolder);
    card.appendChild(info);
    card.appendChild(actions);

    const entry = { card, mapHolder, info, actions, mine, mapKey: "", liveId: track.liveId };

    (liveCards[track.liveId] = liveCards[track.liveId] || new Set()).add(entry);

    refreshLiveCard(entry, track);

    card.addEventListener("click", (e) => {
        if (e.target.closest("button")) return;
        openLiveViewer(track.chatId);
    });

    return card;
}

function refreshAllLiveCards(liveId) {

    const track = liveTracks[liveId];
    const set = liveCards[liveId];

    if (!track || !set) return;

    set.forEach((entry) => {
        if (!entry.card.isConnected) { set.delete(entry); return; }
        refreshLiveCard(entry, track);
    });
}

// keeps "Updated 12s ago" / "Ends in ..." honest and expires finished shares
setInterval(() => {

    Object.keys(liveCards).forEach(refreshAllLiveCards);

    if (liveViewer) liveViewer.refresh();

}, 10000);

// ---------- sending my position ----------

async function requestLiveWakeLock() {

    try {

        if ("wakeLock" in navigator && !liveWakeLock) {
            liveWakeLock = await navigator.wakeLock.request("screen");
            liveWakeLock.addEventListener("release", () => { liveWakeLock = null; });
        }

    } catch (err) { /* not allowed / not supported - sharing still works */ }
}

function releaseLiveWakeLockIfIdle() {

    if (Object.keys(myLiveWatches).length) return;

    if (liveWakeLock) {
        liveWakeLock.release().catch(() => {});
        liveWakeLock = null;
    }
}

document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && Object.keys(myLiveWatches).length) {
        requestLiveWakeLock();
    }
});

function stopLiveWatch(liveId) {

    const w = myLiveWatches[liveId];
    if (!w) return;

    if (w.watchId != null) navigator.geolocation.clearWatch(w.watchId);
    clearTimeout(w.endTimer);

    delete myLiveWatches[liveId];

    releaseLiveWakeLockIfIdle();
}

function startLiveWatch(liveId, until) {

    if (!liveId || myLiveWatches[liveId] || !navigator.geolocation) return;
    if (!(until > Date.now())) return;

    const w = myLiveWatches[liveId] = {
        watchId: null,
        endTimer: null,
        lastSentAt: 0,
        lastLat: null,
        lastLng: null,
        until
    };

    w.watchId = navigator.geolocation.watchPosition(
        (pos) => {

            const now = Date.now();

            if (now >= w.until) { stopLiveWatch(liveId); return; }
            if (!socket.connected) return;

            const lat = pos.coords.latitude;
            const lng = pos.coords.longitude;

            if (now - w.lastSentAt < LIVE_SEND_MIN_MS) return;

            const moved = w.lastLat == null
                ? Infinity
                : haversineMeters({ lat: w.lastLat, lng: w.lastLng }, { lat, lng });

            if (moved < LIVE_MIN_MOVE_M && now - w.lastSentAt < LIVE_SEND_MAX_MS) return;

            w.lastSentAt = now;
            w.lastLat = lat;
            w.lastLng = lng;

            socket.emit("live-location-update", {
                liveId,
                lat,
                lng,
                accuracy: pos.coords.accuracy
            });
        },
        (err) => {

            if (err && err.code === 1) {
                socket.emit("live-location-stop", { liveId });
                stopLiveWatch(liveId);
                showNiceAlert("Location permission was turned off, so live location sharing stopped.", { title: "Sharing stopped" });
            }
        },
        { enableHighAccuracy: true, maximumAge: 5000, timeout: 30000 }
    );

    w.endTimer = setTimeout(() => stopLiveWatch(liveId), Math.max(0, until - Date.now()));

    requestLiveWakeLock();
}

function stopLiveShare(liveId) {

    socket.emit("live-location-stop", { liveId });
    stopLiveWatch(liveId);

    const t = liveTracks[liveId];

    if (t) {
        t.ended = true;
        refreshAllLiveCards(liveId);
        if (liveViewer) liveViewer.refresh();
    }
}

function startLiveShare(chatId, durationSeconds) {

    if (!chatId) return;

    if (!navigator.geolocation) {
        showNiceAlert("Location isn't available on this device or browser.", { title: "Can't share location" });
        return;
    }

    if (!window.isSecureContext) {
        showNiceAlert("Location only works on a secure (https) connection.", { title: "Can't share location" });
        return;
    }

    navigator.geolocation.getCurrentPosition(
        (pos) => {

            socket.emit("chat-message", {
                toId: chatId,
                attachment: {
                    kind: "location",
                    liveStart: true,
                    duration: durationSeconds,
                    lat: pos.coords.latitude,
                    lng: pos.coords.longitude,
                    accuracy: pos.coords.accuracy
                }
            });
        },
        (err) => showNiceAlert(locationErrorText(err), { title: "Location unavailable" }),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 10000 }
    );
}

socket.on("live-share-started", ({ liveId, until } = {}) => startLiveWatch(liveId, until));

socket.on("live-shares", (list) => {
    (Array.isArray(list) ? list : []).forEach(item => startLiveWatch(item.liveId, item.until));
});

socket.on("live-location", (p = {}) => {

    if (!p.liveId || !me) return;

    let track = liveTracks[p.liveId];

    if (!track) {
        track = liveTracks[p.liveId] = {
            liveId: p.liveId,
            messageId: p.messageId,
            ownerId: p.ownerId,
            ownerName: p.ownerName,
            chatId: p.ownerId === me.id ? p.toId : p.ownerId
        };
    }

    track.lat = Number(p.lat);
    track.lng = Number(p.lng);
    track.accuracy = p.accuracy;
    track.at = p.at || Date.now();
    track.until = p.until;
    track.ended = false;

    refreshAllLiveCards(p.liveId);
    if (liveViewer) liveViewer.refresh();
});

socket.on("live-location-ended", (p = {}) => {

    const track = liveTracks[p.liveId];

    if (track) track.ended = true;

    stopLiveWatch(p.liveId);

    refreshAllLiveCards(p.liveId);
    if (liveViewer) liveViewer.refresh();
});

// ---------- live map viewer (Leaflet) ----------

let leafletPromise = null;

function loadLeaflet() {

    if (window.L) return Promise.resolve();
    if (leafletPromise) return leafletPromise;

    leafletPromise = new Promise((resolve, reject) => {

        const css = document.createElement("link");
        css.rel = "stylesheet";
        css.href = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css";
        document.head.appendChild(css);

        const script = document.createElement("script");
        script.src = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js";
        script.onload = () => resolve();
        script.onerror = () => { leafletPromise = null; reject(new Error("map library failed to load")); };
        document.head.appendChild(script);
    });

    return leafletPromise;
}

async function openLiveViewer(chatId) {

    if (!chatId) return;

    if (liveViewer) liveViewer.close();

    const overlay = document.createElement("div");
    overlay.className = "live-viewer";
    overlay.innerHTML =
        '<div class="live-viewer-head">' +
            '<button type="button" class="live-viewer-back" aria-label="Close"><i class="fa-solid fa-arrow-left"></i></button>' +
            '<div class="live-viewer-title"><strong>Live location</strong><small></small></div>' +
        '</div>' +
        '<div class="live-viewer-map"><div class="live-viewer-loading">Loading map…</div></div>' +
        '<div class="live-viewer-foot">' +
            '<div class="live-viewer-lines"></div>' +
            '<div class="live-viewer-actions"></div>' +
        '</div>';

    document.body.appendChild(overlay);

    const mapEl = overlay.querySelector(".live-viewer-map");
    const titleSmall = overlay.querySelector(".live-viewer-title small");
    const linesEl = overlay.querySelector(".live-viewer-lines");
    const actionsEl = overlay.querySelector(".live-viewer-actions");

    const otherName =
        (friendProfiles[chatId] && friendProfiles[chatId].name) ||
        (usersOnline[chatId] && usersOnline[chatId].name) ||
        (activeChat && activeChat.id === chatId && activeChat.name) ||
        "Contact";

    titleSmall.textContent = `You and ${otherName}`;

    let map = null;
    let follow = true;
    let fitting = false;
    let closed = false;
    const markers = {}; // ownerId -> { marker, circle }

    const viewer = {

        close() {
            closed = true;
            if (map) { map.remove(); map = null; }
            overlay.remove();
            if (liveViewer === viewer) liveViewer = null;
        },

        refresh() {

            if (closed || !map || !me) return;

            const owners = {};

            Object.values(liveTracks).forEach((t) => {

                if (t.chatId !== chatId || t.lat == null || isNaN(t.lat)) return;

                const cur = owners[t.ownerId];
                const better =
                    !cur ||
                    (isLiveActive(t) && !isLiveActive(cur)) ||
                    (isLiveActive(t) === isLiveActive(cur) && (t.at || 0) > (cur.at || 0));

                if (better) owners[t.ownerId] = t;
            });

            // markers
            Object.keys(markers).forEach((id) => {
                if (!owners[id]) {
                    map.removeLayer(markers[id].marker);
                    map.removeLayer(markers[id].circle);
                    delete markers[id];
                }
            });

            const points = [];

            Object.keys(owners).forEach((id) => {

                const t = owners[id];
                const latlng = [t.lat, t.lng];
                const isMe = id === me.id;
                const active = isLiveActive(t);

                points.push(latlng);

                if (!markers[id]) {

                    const initial = ((isMe ? "You" : (t.ownerName || otherName)).trim()[0] || "?").toUpperCase();

                    const icon = L.divIcon({
                        className: "live-marker",
                        html: `<div class="live-marker-pin ${isMe ? "me" : "them"}"><span>${escapeHtml(initial)}</span></div>`,
                        iconSize: [38, 46],
                        iconAnchor: [19, 44]
                    });

                    markers[id] = {
                        marker: L.marker(latlng, { icon }).addTo(map),
                        circle: L.circle(latlng, {
                            radius: Math.max(5, Number(t.accuracy) || 20),
                            color: isMe ? "#2563eb" : "#10b981",
                            weight: 1,
                            fillOpacity: 0.12
                        }).addTo(map)
                    };
                }

                markers[id].marker.setLatLng(latlng);
                markers[id].circle.setLatLng(latlng);
                markers[id].circle.setRadius(Math.max(5, Number(t.accuracy) || 20));

                const el = markers[id].marker.getElement();
                if (el) el.classList.toggle("ended", !active);
            });

            // keep everyone in view until the user pans/zooms themselves
            if (follow && points.length) {

                fitting = true;

                if (points.length === 1) {
                    map.setView(points[0], Math.max(map.getZoom(), 16), { animate: false });
                } else {
                    map.fitBounds(points, { padding: [60, 60], maxZoom: 17, animate: false });
                }

                fitting = false;
            }

            // lines under the map
            const ids = Object.keys(owners);

            if (!ids.length) {
                linesEl.textContent = "Nobody is sharing a location right now.";
            } else {

                linesEl.innerHTML = "";

                ids.forEach((id) => {

                    const t = owners[id];
                    const row = document.createElement("div");
                    const who = id === me.id ? "You" : (t.ownerName || otherName);
                    const acc = Number(t.accuracy);

                    row.textContent =
                        `${who} · ${isLiveActive(t) ? "updated " + formatAgo(t.at) : "sharing ended"}` +
                        (isFinite(acc) && acc > 0 ? ` · ±${Math.round(acc)} m` : "");

                    linesEl.appendChild(row);
                });

                if (owners[me.id] && ids.length > 1) {

                    const otherId = ids.find(id => id !== me.id);
                    const d = haversineMeters(owners[me.id], owners[otherId]);

                    const dist = document.createElement("div");
                    dist.className = "live-viewer-distance";
                    dist.textContent = `${formatDistance(d)} apart`;
                    linesEl.appendChild(dist);
                }
            }

            // buttons
            actionsEl.replaceChildren();

            const mine = Object.values(liveTracks).find(t =>
                t.ownerId === me.id && t.chatId === chatId && isLiveActive(t)
            );

            if (mine) {

                const stop = document.createElement("button");
                stop.type = "button";
                stop.textContent = "Stop sharing my location";
                stop.addEventListener("click", () => stopLiveShare(mine.liveId));
                actionsEl.appendChild(stop);

            } else {

                const share = document.createElement("button");
                share.type = "button";
                share.className = "primary";
                share.textContent = "Share my live location (1 hour)";
                share.addEventListener("click", () => startLiveShare(chatId, 3600));
                actionsEl.appendChild(share);
            }

            const recenter = document.createElement("button");
            recenter.type = "button";
            recenter.textContent = "Recenter";
            recenter.addEventListener("click", () => { follow = true; viewer.refresh(); });
            actionsEl.appendChild(recenter);
        }
    };

    liveViewer = viewer;

    overlay.querySelector(".live-viewer-back").addEventListener("click", () => viewer.close());

    try {
        await loadLeaflet();
    } catch (err) {
        mapEl.innerHTML = '<div class="live-viewer-loading">The map couldn\'t load. Check your connection.</div>';
        return;
    }

    if (closed) return;

    mapEl.innerHTML = "";

    map = L.map(mapEl, { zoomControl: true }).setView([0, 0], 2);

    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: "© OpenStreetMap contributors"
    }).addTo(map);

    map.on("dragstart", () => { follow = false; });
    map.on("zoomstart", () => { if (!fitting) follow = false; });

    setTimeout(() => { if (map) map.invalidateSize(); }, 50);

    viewer.refresh();
}

if ($id("startLiveLocationBtn")) {
    $id("startLiveLocationBtn").addEventListener("click", () => {

        if (!activeChat || activeChat.isGroup) return;

        const duration = Number($id("liveDurationSelect").value) || 3600;

        locationRequestToken++;
        closeModal($id("shareLocationModal"));

        startLiveShare(activeChat.id, duration);
    });
}

// ---- view once ----

function buildViewOnceEl(kind, mine, opened, messageId) {

    const label = kind === "video" ? "Video" : kind === "audio" ? "Voice message" : "Photo";

    const el = document.createElement(!mine && !opened ? "button" : "div");
    el.className = "view-once-bubble" + (opened ? " opened" : "") + (!mine && !opened ? " view-once-open" : "");
    if (el.tagName === "BUTTON") el.type = "button";

    el.innerHTML =
        '<span class="view-once-icon-stack"><i class="fa-regular fa-circle"></i><span>1</span></span>' +
        `<span class="view-once-text">${opened ? "Opened" : label}</span>`;

    if (!mine && !opened) {

        el.addEventListener("click", (e) => {

            e.stopPropagation();

            if (!activeChat || el.dataset.busy) return;

            el.dataset.busy = "1";
            el.lastElementChild.textContent = "Opening…";

            socket.emit("open-view-once", { toId: activeChat.id, messageId });
        });
    }

    return el;
}

async function showViewOnceViewer(url, kind) {

    const overlay = document.createElement("div");
    overlay.className = "media-lightbox view-once-viewer";
    overlay.innerHTML = '<div class="view-once-loading">Loading…</div>';
    document.body.appendChild(overlay);

    let blobUrl = null;
    let player = null;

    const dismiss = () => {
        if (player && player._audio) player._audio.pause();
        overlay.remove();
        if (blobUrl) URL.revokeObjectURL(blobUrl);
    };

    try {

        const r = await fetch(url);
        if (!r.ok) throw new Error("download failed");

        blobUrl = URL.createObjectURL(await r.blob());

    } catch (err) {

        dismiss();
        showNiceAlert("This couldn't be loaded, and view-once media can't be opened a second time.", { title: "Couldn't open", });
        return;
    }

    overlay.innerHTML = "";

    const label = kind === "video" ? "Video" : kind === "audio" ? "Voice message" : "Photo";
    const who = (activeChat && activeChat.name) ? activeChat.name : "";

    const top = document.createElement("div");
    top.className = "vo-topbar";
    top.innerHTML =
        '<button type="button" class="vo-close" aria-label="Close"><i class="fa-solid fa-arrow-left"></i></button>' +
        `<div class="vo-title"><strong>${escapeHtml(who)}</strong>` +
        `<small><span class="view-once-icon-stack">1</span> ${label} · View once</small></div>`;
    top.querySelector(".vo-close").addEventListener("click", dismiss);

    let media;

    if (kind === "video") {
        media = document.createElement("video");
        media.controls = true;
        media.autoplay = true;
        media.playsInline = true;
        media.setAttribute("controlsList", "nodownload noremoteplayback");
        media.disablePictureInPicture = true;
        media.src = blobUrl;
    } else if (kind === "audio") {
        media = document.createElement("div");
        media.className = "vo-audio";
        player = buildVoiceNotePlayer(blobUrl, { autoplay: true });
        media.appendChild(player);
    } else {
        media = document.createElement("img");
        media.draggable = false;
        media.src = blobUrl;
        // tapping the photo (not the controls) closes it
        media.addEventListener("click", dismiss);
    }

    media.addEventListener("contextmenu", (e) => e.preventDefault());

    const foot = document.createElement("div");
    foot.className = "vo-footer";
    foot.textContent = `This ${label.toLowerCase()} can only be opened once`;

    overlay.appendChild(top);
    overlay.appendChild(media);
    overlay.appendChild(foot);
}

socket.on("view-once-content", ({ messageId, url, kind, expired } = {}) => {

    if (expired || !url) {
        showNiceAlert("This was already opened.", { title: "View once" });
        markViewOnceOpened(messageId, kind);
        return;
    }

    showViewOnceViewer(url, kind);
});

function markViewOnceOpened(messageId, kind) {

    if (!messagesEl || !messageId) return;

    const row = messagesEl.querySelector(`[data-message-id="${String(messageId).replace(/["\\]/g, "")}"]`);
    if (!row) return;

    const old = row.querySelector(".view-once-bubble");
    if (!old) return;

    old.replaceWith(buildViewOnceEl(kind, row.classList.contains("mine"), true, messageId));
}

socket.on("view-once-opened", ({ messageId, kind } = {}) => markViewOnceOpened(messageId, kind));

// returns an element for the kinds handled here, or null so the
// original renderAttachment code carries on
function renderRichAttachment(att) {

    const kind = att && att.kind;

    if (kind === "location") return renderLocationCard(att);
    if (kind === "contact") return renderContactCard(att);

    if (kind === "gif") {

        const img = document.createElement("img");
        img.className = "gif-msg chat-media";
        img.alt = "GIF";
        img.loading = "lazy";
        img.decoding = "async";
        img.referrerPolicy = "no-referrer";
        img.addEventListener("error", () => img.replaceWith(mediaUnavailable("GIF couldn't load")));
        img.src = att.url;
        return img;
    }

    if (kind === "image") {

        const img = document.createElement("img");
        img.className = "chat-media chat-image";
        img.alt = att.name || "Photo";
        img.loading = "lazy";
        img.decoding = "async";
        img.addEventListener("error", () => img.replaceWith(mediaUnavailable("Photo unavailable")));
        img.addEventListener("click", (e) => {
            e.stopPropagation();
            openMediaLightbox(att.url, att.name);
        });
        img.src = att.url;
        return img;
    }

    if (kind === "video") {

        const video = document.createElement("video");
        video.className = "chat-media chat-video";
        video.controls = true;
        video.playsInline = true;
        video.setAttribute("playsinline", "");
        video.preload = "metadata";
        video.addEventListener("error", () => video.replaceWith(mediaUnavailable("Video unavailable")));
        // #t=0.1 makes iOS Safari paint a first frame instead of a black box
        video.src = att.url + "#t=0.1";
        return video;
    }

    if (kind === "audio") {

        return buildVoiceNotePlayer(att.url);
    }

    return null;
}

function renderAttachment(
    att
) {

    const rich = renderRichAttachment(att);
    if (rich) return rich;

    if (att.kind === "sticker" && att.url) {
        return buildPhotoSticker(att.url);
    }

    if (
        att.kind === "sticker"
    ) {

        const emoji = att.emoji || "🙂";

        const wrap =
            document.createElement("div");

        wrap.className = "sticker-msg-wrap";

        const span =
            document.createElement(
                "span"
            );

        span.className =
            "sticker-emoji";

        span.textContent = emoji;
        twemojify(span);

        wrap.appendChild(span);
        attachPress(span,
            () => openStickerSheet({ key: emoji, emoji }),
            () => openStickerSheet({ key: emoji, emoji }));

        return wrap;

    }


    if (
        att.kind === "gif"
    ) {

        const img =
            document.createElement("img");

        img.src = att.url;
        img.alt = "GIF";
        img.className = "gif-msg";
        img.loading = "lazy";

        return img;

    }


    if (
        att.kind === "image"
    ) {

        const img =
            document.createElement(
                "img"
            );


        img.src =
            att.url;

        img.alt =
            att.name;


        return img;

    }


    if (
        att.kind === "video"
    ) {

        const video =
            document.createElement(
                "video"
            );


        video.src =
            att.url;

        video.controls =
            true;


        return video;

    }


    if (
        att.kind === "audio"
    ) {

        const audio =
            document.createElement(
                "audio"
            );


        audio.src =
            att.url;

        audio.controls =
            true;


        return audio;

    }


    const link =
        document.createElement(
            "a"
        );


    link.className =
        "file-chip";


    link.href =
        att.url;

    link.target =
        "_blank";

    link.download =
        att.name;


    link.innerHTML = `
        <span class="file-icon">
            📄
        </span>

        <span>
            ${escapeHtml(
                att.name
            )}
        </span>
    `;


    const wrap = document.createElement("div");
    wrap.className = "file-chip-wrap";
    wrap.appendChild(link);

    const shareBtn = document.createElement("button");
    shareBtn.type = "button";
    shareBtn.className = "file-share-btn";
    shareBtn.title = "Share";
    shareBtn.innerHTML = '<i class="fa-solid fa-share-nodes"></i>';

    shareBtn.addEventListener("click", (e) => {

        e.stopPropagation();
        e.preventDefault();

        shareAttachment(att);

        shareBtn.innerHTML = '<i class="fa-solid fa-check"></i>';
        setTimeout(() => {
            shareBtn.innerHTML = '<i class="fa-solid fa-share-nodes"></i>';
        }, 1500);
    });

    wrap.appendChild(shareBtn);

    return wrap;

}


// ============================================================
// FILE SHARING
// ============================================================

// attachBtn now opens the attach-menu dropdown (Document / Photos & Videos /
// Camera / Contact / Poll / Location) instead of jumping straight to the
// file picker - see the ATTACH MENU section (bottom of file) for the
// dropdown wiring and for what each option does with fileInput.

let pendingFile = null;
let pendingForcedKind = null;
let pendingViewOnce = false;

if (fileInput) {

    fileInput.addEventListener(
        "change",
        () => {

            const file =
                fileInput.files[0];

            if (
                !file ||
                !activeChat
            ) {
                fileInput.value = "";
                return;
            }

            pendingFile = file;
            showMediaPreview(file);

        }
    );

}


function showMediaPreview(file) {

    const bar = document.getElementById("mediaPreviewBar");
    const thumb = document.getElementById("mediaPreviewThumb");
    const nameEl = document.getElementById("mediaPreviewName");
    const sizeEl = document.getElementById("mediaPreviewSize");

    if (!bar) return;

    // "view once" only applies to photos and videos in one-to-one chats
    const voBtn = document.getElementById("viewOnceToggleBtn");
    if (voBtn) {
        const isMedia = !!file.type && (file.type.startsWith("image/") || file.type.startsWith("video/"));
        const allowed = isMedia && !(activeChat && activeChat.isGroup);
        voBtn.style.display = allowed ? "" : "none";
        if (!allowed) {
            pendingViewOnce = false;
            voBtn.classList.remove("active");
            voBtn.setAttribute("aria-pressed", "false");
        }
    }

    if (nameEl) nameEl.textContent = file.name || "attachment";

    if (sizeEl) {

        const kb = file.size / 1024;
        sizeEl.textContent =
            kb > 1024
                ? `${(kb / 1024).toFixed(1)} MB`
                : `${Math.max(1, Math.round(kb))} KB`;

    }

    if (thumb) {

        if (file.type && file.type.startsWith("image/")) {

            thumb.innerHTML = "";
            thumb.style.backgroundImage = `url("${URL.createObjectURL(file)}")`;
            thumb.classList.add("has-image");

        } else {

            thumb.style.backgroundImage = "";
            thumb.classList.remove("has-image");

            const icon =
                file.type && file.type.startsWith("video/") ? "fa-file-video" :
                file.type && file.type.startsWith("audio/") ? "fa-file-audio" :
                "fa-file";

            thumb.innerHTML = `<i class="fa-regular ${icon}"></i>`;

        }

    }

    bar.classList.remove("hidden");

}


function clearMediaPreview() {

    pendingFile = null;
    pendingForcedKind = null;
    pendingViewOnce = false;

    const bar = document.getElementById("mediaPreviewBar");
    if (bar) bar.classList.add("hidden");

    const viewOnceBtn = document.getElementById("viewOnceToggleBtn");
    if (viewOnceBtn) {
        viewOnceBtn.classList.remove("active");
        viewOnceBtn.setAttribute("aria-pressed", "false");
    }

    if (fileInput) fileInput.value = "";

}


(function wireMediaPreviewBar() {

    const closeBtn = document.getElementById("mediaPreviewClose");
    const viewOnceBtn = document.getElementById("viewOnceToggleBtn");

    if (closeBtn) {
        closeBtn.addEventListener("click", clearMediaPreview);
    }

    if (viewOnceBtn) {
        viewOnceBtn.addEventListener("click", () => {
            pendingViewOnce = !pendingViewOnce;
            viewOnceBtn.classList.toggle("active", pendingViewOnce);
            viewOnceBtn.setAttribute("aria-pressed", String(pendingViewOnce));
        });
    }

})();


async function uploadAndSend(
    file,
    forcedKind,
    extra
) {

    const formData =
        new FormData();


    formData.append(
        "file",
        file
    );


    try {

        const res =
            await fetch(
                "/upload",
                {
                    method: "POST",
                    body: formData
                }
            );


        if (!res.ok) {

            showNiceAlert(
                "Upload failed",
                { title: "Upload failed", icon: "fa-cloud-arrow-up" }
            );

            return;

        }


        const data =
            await res.json();


        if (forcedKind) {

            data.kind =
                forcedKind;

        }


        socket.emit(
            "chat-message",
            {
                toId:
                    activeChat.id,
                attachment:
                    data,
                caption: (extra && extra.caption) || undefined,
                viewOnce: !!(extra && extra.viewOnce),
                replyTo: (extra && extra.replyTo) || undefined
            }
        );

    }

    catch (err) {

        console.error(
            err
        );

        showNiceAlert(
            "Upload failed",
            { title: "Upload failed", icon: "fa-cloud-arrow-up" }
        );

    }

}


// ============================================================
// EMOJI & STICKERS
// ============================================================
//
// Two independent pickers share this panel:
//  - Emoji: a categorized, searchable emoji keyboard with a
//    "Recent" tray. Browsers don't expose an API to read a phone's
//    or computer's own emoji keyboard, but the OS picker still works
//    for free the moment textInput is focused - Windows: Win + . ,
//    macOS: Ctrl + Cmd + Space, and any mobile keyboard's emoji key.
//    This in-app picker is there so it also works on devices/browsers
//    that don't offer a native one, and so search works everywhere.
//  - Stickers: bigger tappable "stamps" organised into packs, plus a
//    "Favorites" pack the user builds by starring stickers - starring
//    works both from the picker and from a sticker already sent in
//    the chat. Favorites persist in localStorage.

const EMOJI_CATEGORIES = [
    { key: "recent", label: "Recent", icon: "🕒", items: [] },
    { key: "smileys", label: "Smileys & People", icon: "😀", items: [
        ["😀","grinning"], ["😁","beaming"], ["😂","joy"], ["🤣","rofl"],
        ["😊","smiling"], ["😇","halo"], ["🙂","slight smile"], ["🙃","upside down"],
        ["😉","wink"], ["😌","relieved"], ["😍","heart eyes"], ["🥰","hearts"],
        ["😘","kiss"], ["😗","kissing"], ["😙","kissing smiling"], ["😚","kissing closed eyes"],
        ["😋","yum"], ["😛","tongue"], ["😜","wink tongue"], ["🤪","zany"],
        ["😝","squint tongue"], ["🤑","money mouth"], ["🤗","hug"], ["🤭","hand over mouth"],
        ["🤫","shush"], ["🤔","thinking"], ["🤐","zipper mouth"], ["🤨","raised eyebrow"],
        ["😐","neutral"], ["😑","expressionless"], ["😶","no mouth"], ["😏","smirk"],
        ["😒","unamused"], ["🙄","eye roll"], ["😬","grimace"], ["🤥","lying"],
        ["😴","sleeping"], ["😪","sleepy"], ["😷","mask"], ["🤒","thermometer"],
        ["🤕","bandage head"], ["🤢","nauseated"], ["🤮","vomit"], ["🥵","hot"],
        ["🥶","cold"], ["😵","dizzy"], ["🤯","mind blown"], ["🥳","party"],
        ["😎","sunglasses cool"], ["🤓","nerd"], ["🧐","monocle"], ["😕","confused"],
        ["😟","worried"], ["🙁","frown"], ["😮","open mouth"], ["😯","hushed"],
        ["😲","astonished"], ["😳","flushed"], ["🥺","pleading"], ["😦","frowning"],
        ["😧","anguished"], ["😨","fearful"], ["😰","anxious sweat"], ["😥","sad relieved"],
        ["😢","crying"], ["😭","sobbing"], ["😱","screaming"], ["😖","confounded"],
        ["😣","persevering"], ["😞","disappointed"], ["😓","downcast sweat"], ["😩","weary"],
        ["😫","tired"], ["🥱","yawn"], ["😤","triumph huff"], ["😡","pouting angry"],
        ["😠","angry"], ["🤬","cursing"], ["😈","smiling devil"], ["👿","angry devil"],
        ["💀","skull"], ["👻","ghost"], ["👽","alien"], ["🤖","robot"],
        ["😺","cat smile"], ["😹","cat joy"], ["👍","thumbs up"], ["👎","thumbs down"],
        ["👊","fist bump"], ["✊","raised fist"], ["🤝","handshake"], ["🙏","pray thanks"],
        ["👏","clap"], ["🙌","raise hands"], ["👐","open hands"], ["🤲","palms up"],
        ["💪","muscle"], ["🫶","heart hands"], ["👋","wave"], ["✌️","peace"],
        ["🤞","fingers crossed"], ["👌","ok hand"], ["👆","point up"], ["👇","point down"],
        ["👈","point left"], ["👉","point right"], ["✋","raised hand"], ["🤟","love you"]
    ]},
    { key: "hearts", label: "Love", icon: "❤️", items: [
        ["❤️","red heart"], ["🧡","orange heart"], ["💛","yellow heart"], ["💚","green heart"],
        ["💙","blue heart"], ["💜","purple heart"], ["🖤","black heart"], ["🤍","white heart"],
        ["🤎","brown heart"], ["💔","broken heart"], ["❣️","heart exclamation"], ["💕","two hearts"],
        ["💞","revolving hearts"], ["💓","beating heart"], ["💗","growing heart"], ["💖","sparkling heart"],
        ["💘","heart arrow"], ["💝","heart ribbon"], ["💟","heart decoration"]
    ]},
    { key: "animals", label: "Animals & Nature", icon: "🐶", items: [
        ["🐶","dog"], ["🐱","cat"], ["🐭","mouse"], ["🐹","hamster"],
        ["🐰","rabbit"], ["🦊","fox"], ["🐻","bear"], ["🐼","panda"],
        ["🐨","koala"], ["🐯","tiger"], ["🦁","lion"], ["🐮","cow"],
        ["🐷","pig"], ["🐸","frog"], ["🐵","monkey"], ["🐔","chicken"],
        ["🐧","penguin"], ["🐦","bird"], ["🦆","duck"], ["🦅","eagle"],
        ["🦉","owl"], ["🦇","bat"], ["🐺","wolf"], ["🐗","boar"],
        ["🐴","horse"], ["🦄","unicorn"], ["🐝","bee"], ["🐛","caterpillar"],
        ["🦋","butterfly"], ["🐌","snail"], ["🐞","ladybug"], ["🐜","ant"],
        ["🐢","turtle"], ["🐍","snake"], ["🦎","lizard"], ["🐙","octopus"],
        ["🦑","squid"], ["🦀","crab"], ["🐠","fish"], ["🐬","dolphin"],
        ["🐳","whale"], ["🦈","shark"], ["🐊","crocodile"], ["🐘","elephant"],
        ["🦒","giraffe"], ["🦓","zebra"], ["🦍","gorilla"], ["🌵","cactus"],
        ["🌲","tree"], ["🌳","deciduous tree"], ["🌴","palm tree"], ["🌸","cherry blossom"],
        ["🌼","blossom"], ["🌻","sunflower"], ["🌹","rose"], ["🍀","clover"],
        ["🍁","maple leaf"], ["🌙","crescent moon"], ["☀️","sun"], ["⭐","star"],
        ["🌈","rainbow"], ["☁️","cloud"], ["⚡","lightning"]
    ]},
    { key: "food", label: "Food & Drink", icon: "🍕", items: [
        ["🍏","green apple"], ["🍎","red apple"], ["🍐","pear"], ["🍊","orange"],
        ["🍋","lemon"], ["🍌","banana"], ["🍉","watermelon"], ["🍇","grapes"],
        ["🍓","strawberry"], ["🫐","blueberries"], ["🍈","melon"], ["🍒","cherries"],
        ["🍑","peach"], ["🥭","mango"], ["🍍","pineapple"], ["🥥","coconut"],
        ["🥝","kiwi"], ["🍅","tomato"], ["🍆","eggplant"], ["🥑","avocado"],
        ["🥦","broccoli"], ["🥕","carrot"], ["🌽","corn"], ["🌶️","pepper"],
        ["🥔","potato"], ["🍞","bread"], ["🥐","croissant"], ["🥖","baguette"],
        ["🧀","cheese"], ["🥚","egg"], ["🍳","fried egg"], ["🥞","pancakes"],
        ["🥓","bacon"], ["🍔","burger"], ["🍟","fries"], ["🍕","pizza"],
        ["🌭","hotdog"], ["🌮","taco"], ["🌯","burrito"], ["🥗","salad"],
        ["🍝","pasta"], ["🍜","noodles"], ["🍲","stew"], ["🍣","sushi"],
        ["🍱","bento"], ["🍤","shrimp"], ["🍦","icecream"], ["🍩","donut"],
        ["🍪","cookie"], ["🎂","cake"], ["🍰","shortcake"], ["🧁","cupcake"],
        ["🍫","chocolate"], ["🍬","candy"], ["🍭","lollipop"], ["☕","coffee"],
        ["🍵","tea"], ["🧃","juice box"], ["🥤","soda"], ["🍺","beer"],
        ["🍷","wine"], ["🥂","cheers"], ["🍾","champagne"], ["🍹","cocktail"]
    ]},
    { key: "activities", label: "Activities", icon: "⚽", items: [
        ["⚽","soccer"], ["🏀","basketball"], ["🏈","football"], ["⚾","baseball"],
        ["🎾","tennis"], ["🏐","volleyball"], ["🏉","rugby"], ["🎱","8 ball"],
        ["🏓","ping pong"], ["🏸","badminton"], ["🥊","boxing"], ["🥋","martial arts"],
        ["⛳","golf"], ["🏹","archery"], ["🎣","fishing"], ["🥇","gold medal"],
        ["🏆","trophy"], ["🎮","gamepad"], ["🎲","dice"], ["♟️","chess"],
        ["🎯","dart"], ["🎳","bowling"], ["🎨","art"], ["🎭","masks"],
        ["🎤","mic"], ["🎧","headphones"], ["🎸","guitar"], ["🎹","piano"],
        ["🥁","drum"], ["🎺","trumpet"], ["🎬","clapper"], ["📚","books"]
    ]},
    { key: "travel", label: "Travel & Places", icon: "✈️", items: [
        ["🚗","car"], ["🚕","taxi"], ["🚙","suv"], ["🚌","bus"],
        ["🏍️","motorcycle"], ["🚲","bike"], ["✈️","plane"], ["🚀","rocket"],
        ["🚁","helicopter"], ["🚆","train"], ["🚢","ship"], ["⛵","sailboat"],
        ["🚦","traffic light"], ["🗺️","map"], ["🗽","liberty"], ["🗼","tower"],
        ["🏰","castle"], ["🏝️","island"], ["🏔️","mountain"], ["🌋","volcano"],
        ["🏕️","camping"], ["🏟️","stadium"], ["🎡","ferris wheel"], ["🎢","rollercoaster"]
    ]},
    { key: "objects", label: "Objects", icon: "💡", items: [
        ["📱","phone"], ["💻","laptop"], ["⌨️","keyboard"], ["🖥️","desktop"],
        ["🖨️","printer"], ["📷","camera"], ["🎥","video camera"], ["📺","tv"],
        ["📞","telephone"], ["⏰","alarm"], ["⏳","hourglass"], ["🔋","battery"],
        ["💡","bulb"], ["🔦","flashlight"], ["🕯️","candle"], ["📖","open book"],
        ["📝","memo"], ["✏️","pencil"], ["📌","pin"], ["📎","clip"],
        ["🔒","lock"], ["🔑","key"], ["🔨","hammer"], ["🛠️","tools"],
        ["💰","money bag"], ["💵","dollar"], ["💳","card"], ["🎁","gift"],
        ["🛒","cart"], ["📦","package"], ["✉️","envelope"], ["📬","mailbox"]
    ]},
    { key: "symbols", label: "Symbols", icon: "✅", items: [
        ["✅","check"], ["❌","cross"], ["❗","exclaim"], ["❓","question"],
        ["‼️","double exclaim"], ["⚠️","warning"], ["♻️","recycle"], ["🔞","18+"],
        ["🔥","fire"], ["✨","sparkles"], ["💯","100"], ["💢","anger"],
        ["💤","zzz"], ["💦","sweat drops"], ["💨","dash"], ["🕳️","hole"],
        ["🔴","red circle"], ["🟠","orange circle"], ["🟡","yellow circle"], ["🟢","green circle"],
        ["🔵","blue circle"], ["🟣","purple circle"], ["⚪","white circle"], ["⚫","black circle"],
        ["🔺","red triangle"], ["🔻","down triangle"], ["🔶","orange diamond"], ["🔷","blue diamond"]
    ]},
    { key: "flags", label: "Flags", icon: "🏁", items: [
        ["🏁","checkered"], ["🚩","triangular"], ["🎌","crossed flags"], ["🏳️","white flag"],
        ["🏴","black flag"], ["🏳️‍🌈","rainbow flag"], ["🇰🇪","Kenya"], ["🇺🇸","USA"],
        ["🇬🇧","UK"], ["🇨🇦","Canada"], ["🇳🇬","Nigeria"], ["🇿🇦","South Africa"],
        ["🇹🇿","Tanzania"], ["🇺🇬","Uganda"], ["🇮🇳","India"], ["🇨🇳","China"]
    ]}
];

const STICKER_PACKS = [
    { key: "recent", label: "Recent", icon: "fa-regular fa-clock", items: [] },
    { key: "favorites", label: "Favourites", icon: "fa-regular fa-star", items: [] },
    { key: "mine", label: "My stickers", icon: "fa-regular fa-folder-open", items: [] },
    { key: "classic", label: "Classic", items: [
        "😂","😍","🥳","😎","🤩","😭","😱","🥺",
        "😡","🤔","👍","👏","🙌","🔥","💯","❤️",
        "🎉","😴","🤯","🙈","💃","🕺","🤝","👋"
    ]},
    { key: "reactions", label: "Reactions", items: [
        "😆","😊","🥰","😘","😜","🙄","😬","😤",
        "🤗","🫡","🤞","👌","✌️","🤙","👀","💪"
    ]},
    { key: "animals", label: "Animals", items: [
        "🐶","🐱","🐼","🦊","🐨","🦁","🐸","🐵",
        "🐧","🦄","🐝","🦋","🐢","🐙","🦈","🐘"
    ]},
    { key: "party", label: "Party", items: [
        "🎉","🎊","🎈","🎂","🍾","🥂","🎆","🎇",
        "🪅","🎁","🌟","✨","💫","🥳","🎵","🎶"
    ]}
];


// ---- persistence: recent emoji + favorite stickers ----

const RECENT_EMOJI_KEY = "siteChatRecentEmoji";
const FAVORITE_STICKERS_KEY = "siteChatFavoriteStickers";

function loadRecentEmoji() {

    try {
        return JSON.parse(localStorage.getItem(RECENT_EMOJI_KEY) || "[]");
    } catch {
        return [];
    }
}

function saveRecentEmoji(list) {
    localStorage.setItem(RECENT_EMOJI_KEY, JSON.stringify(list.slice(0, 32)));
}

function pushRecentEmoji(emoji) {

    const list = loadRecentEmoji().filter((e) => e !== emoji);
    list.unshift(emoji);
    saveRecentEmoji(list);
    EMOJI_CATEGORIES[0].items = list.map((e) => [e, "recent"]);
}

function loadFavoriteStickers() {

    try {
        return new Set(JSON.parse(localStorage.getItem(FAVORITE_STICKERS_KEY) || "[]"));
    } catch {
        return new Set();
    }
}

let favoriteStickers = loadFavoriteStickers();

function saveFavoriteStickers() {

    localStorage.setItem(
        FAVORITE_STICKERS_KEY,
        JSON.stringify(Array.from(favoriteStickers))
    );
}

function isFavoriteSticker(emoji) {
    return favoriteStickers.has(emoji);
}

function cssEscapeEmoji(str) {

    return window.CSS && CSS.escape
        ? CSS.escape(str)
        : str.replace(/["\\]/g, "\\$&");
}

function toggleFavoriteSticker(emoji) {

    if (favoriteStickers.has(emoji)) {
        favoriteStickers.delete(emoji);
    } else {
        favoriteStickers.add(emoji);
    }

    saveFavoriteStickers();

    // keep every star showing this emoji (picker + any chat bubbles) in sync
    document
        .querySelectorAll(`[data-fav-emoji="${cssEscapeEmoji(emoji)}"]`)
        .forEach((btn) => {
            const active = isFavoriteSticker(emoji);
            btn.classList.toggle("active", active);
            btn.title = active ? "Remove from favorites" : "Add to favorites";
        });

    if (activeStickerPack === "favorites") {
        renderActiveStickerPack();
    }
}


// ---- emoji tab: single flat grid, search still filters it ----

function renderEmojiGrid(filterText) {

    if (!emojiGrid) return;

    emojiGrid.innerHTML = "";

    const q = (filterText || "").trim().toLowerCase();

    const items = EMOJI_CATEGORIES
        .filter((cat) => cat.key !== "recent")
        .flatMap((cat) => cat.items)
        .filter(([, name]) => !q || name.toLowerCase().includes(q));

    if (items.length === 0) {

        const empty = document.createElement("div");
        empty.className = "emoji-empty-hint";
        empty.textContent = "No emoji found.";
        emojiGrid.appendChild(empty);
        return;
    }

    items.forEach(([emoji, name]) => {

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "emoji-item";
        btn.textContent = emoji;
        btn.title = name;

        btn.addEventListener("click", () => insertEmoji(emoji));

        twemojify(btn);

        emojiGrid.appendChild(btn);
    });
}

if (emojiSearch) {

    emojiSearch.addEventListener("input", () => {
        renderEmojiGrid(emojiSearch.value);
    });
}

function insertEmoji(emoji) {

    if (!textInput) return;

    const start = textInput.selectionStart ?? textInput.value.length;
    const end = textInput.selectionEnd ?? textInput.value.length;

    textInput.value =
        textInput.value.slice(0, start) +
        emoji +
        textInput.value.slice(end);

    const cursor = start + emoji.length;

    textInput.focus();
    textInput.setSelectionRange(cursor, cursor);

    pushRecentEmoji(emoji);
}


// ---- sticker tab: packs + favorites ----

let activeStickerPack = "recent";

const RECENT_STICKERS_KEY = "siteChatRecentStickers";

function loadRecentStickers() {
    try {
        return JSON.parse(localStorage.getItem(RECENT_STICKERS_KEY) || "[]");
    } catch (e) {
        return [];
    }
}

function pushRecentSticker(key) {
    const list = [key, ...loadRecentStickers().filter(k => k !== key)].slice(0, 24);
    localStorage.setItem(RECENT_STICKERS_KEY, JSON.stringify(list));
}

function renderStickerCategoryBar() {

    if (!stickerCategoryBar) return;

    stickerCategoryBar.innerHTML = "";

    STICKER_PACKS.forEach((pack) => {

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "emoji-cat-btn sticker-pack-btn" +
            (pack.key === activeStickerPack ? " active" : "");
        btn.title = pack.label;
        btn.setAttribute("aria-label", pack.label);

        if (pack.icon) {
            btn.innerHTML = `<i class="${pack.icon}"></i>`;
        } else {
            btn.textContent = pack.items[0];
            twemojify(btn);
        }

        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            const again = activeStickerPack === pack.key;
            activeStickerPack = pack.key;
            if (pack.key === "mine" && (again || myStickersEmpty())) pickPhoneStickers();
            renderStickerCategoryBar();
            renderActiveStickerPack();
        });

        stickerCategoryBar.appendChild(btn);
    });
}

function makeStickerFavButton(emoji) {
    const starBtn = document.createElement("button");
    starBtn.type = "button";
    starBtn.className = "sticker-fav-btn" + (isFavoriteSticker(emoji) ? " active" : "");
    starBtn.dataset.favEmoji = emoji;
    starBtn.innerHTML = '<i class="fa-solid fa-star"></i>';
    starBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleFavoriteSticker(emoji);
    });
    return starBtn;
}

// tap does one thing, press-and-hold (or right click) another
function attachPress(el, onTap, onHold) {
    let timer = null;
    let held = false;
    const cancel = () => clearTimeout(timer);
    const hold = () => {
        cancel();
        if (held) return;
        held = true;
        onHold();
    };
    el.addEventListener("pointerdown", () => {
        held = false;
        timer = setTimeout(hold, 450);
    });
    ["pointerup", "pointerleave", "pointercancel"].forEach(type => el.addEventListener(type, cancel));
    el.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        hold();
    });
    el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!held) onTap();
        held = false;
    });
}

// turns a saved key (emoji, picture address or "phone:<id>") into something to show and send
function resolveSticker(key) {
    if (key.startsWith("phone:")) {
        const item = (phoneStickers || []).find(i => "phone:" + i.id === key);
        return item ? { key, src: item.src, send: () => sendPhoneSticker(item) } : null;
    }
    if (isStickerUrl(key)) return { key, src: key, send: () => sendPhotoSticker(key) };
    return { key, emoji: key, send: () => sendSticker(key) };
}

// the bottom sheet shown when a sticker is held
function openStickerSheet(sticker, { onSend, onDelete } = {}) {
    const overlay = document.createElement("div");
    overlay.className = "sticker-sheet-overlay";
    const sheet = document.createElement("div");
    sheet.className = "sticker-sheet";

    const preview = document.createElement(sticker.src ? "img" : "span");
    preview.className = "sticker-sheet-preview";
    if (sticker.src) preview.src = sticker.src;
    else preview.textContent = sticker.emoji;
    sheet.appendChild(preview);

    const action = (icon, label, run) => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.innerHTML = `<i class="${icon}"></i> ${label}`;
        btn.addEventListener("click", () => {
            overlay.remove();
            run();
        });
        sheet.appendChild(btn);
    };

    if (onSend) action("fa-solid fa-paper-plane", "Send", onSend);
    const fav = isFavoriteSticker(sticker.key);
    action(fav ? "fa-solid fa-star" : "fa-regular fa-star",
        fav ? "Remove from favourites" : "Add to favourites",
        () => toggleFavoriteSticker(sticker.key));
    if (onDelete) action("fa-regular fa-trash-can", "Delete", onDelete);

    overlay.appendChild(sheet);
    overlay.addEventListener("click", (e) => {
        e.stopPropagation();
        if (e.target === overlay) overlay.remove();
    });
    document.body.appendChild(overlay);
}

function addStickerTile(sticker, onDelete) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sticker-item";
    btn.title = "Send sticker";
    if (sticker.src) {
        const img = document.createElement("img");
        img.src = sticker.src;
        img.alt = "Sticker";
        img.loading = "lazy";
        img.draggable = false;
        img.className = "my-sticker-thumb";
        btn.appendChild(img);
    } else {
        btn.textContent = sticker.emoji;
        twemojify(btn);
    }
    attachPress(btn, sticker.send, () => openStickerSheet(sticker, { onSend: sticker.send, onDelete }));
    stickerGrid.appendChild(btn);
}

function addStickerHint(text) {
    const hint = document.createElement("div");
    hint.className = "emoji-empty-hint";
    hint.textContent = text;
    stickerGrid.appendChild(hint);
}

function renderActiveStickerPack() {

    if (!stickerGrid) return;

    stickerGrid.innerHTML = "";

    if (activeStickerPack === "mine") {
        renderMyStickers();
        return;
    }

    const pack = STICKER_PACKS.find((p) => p.key === activeStickerPack);
    let keys = pack ? pack.items : [];
    if (activeStickerPack === "favorites") keys = Array.from(favoriteStickers);
    if (activeStickerPack === "recent") keys = loadRecentStickers();

    const items = keys.map(resolveSticker).filter(Boolean);
    items.forEach(sticker => addStickerTile(sticker));

    if (!items.length) {
        addStickerHint(activeStickerPack === "recent"
            ? "Stickers you send appear here."
            : "Press and hold a sticker to add it to favourites.");
    }
}

function sendSticker(emoji) {

    if (!activeChat) return;
    pushRecentSticker(emoji);

    socket.emit(
        "chat-message",
        {
            toId: activeChat.id,
            attachment: {
                kind: "sticker",
                emoji
            }
        }
    );

    closeEmojiPanel();
}


// ---- GIF tab: search GIPHY via our own server proxy ----

let gifsLoadedOnce = false;
let gifSearchDebounce = null;
let gifRequestToken = 0;

let gifQuery = "";
let gifNextOffset = 0;
let gifHasMore = false;
let gifLoading = false;

async function loadGifs(query, more = false) {

    if (!gifGrid) return;
    if (more && (gifLoading || !gifHasMore)) return;
    if (!more) {
        gifQuery = query || "";
        gifNextOffset = 0;
        gifHasMore = false;
    }
    gifLoading = true;

    const myToken = ++gifRequestToken;

    if (!more) gifGrid.innerHTML = '<div class="emoji-empty-hint">Loading GIFs…</div>';

    try {

        const res = await fetch(`/api/gifs?q=${encodeURIComponent(gifQuery)}&limit=24&offset=${gifNextOffset}`);
        let data = {};
        try { data = await res.json(); } catch (e) { /* non-JSON error page */ }

        if (myToken !== gifRequestToken) return; // a newer search superseded this one

        gifLoading = false;

        if (!res.ok) {
            if (more) return; // keep what is shown; the next scroll retries
            gifGrid.innerHTML = "";
            const err = document.createElement("div");
            err.className = "emoji-empty-hint";
            err.textContent = data.error || "GIFs are unavailable right now.";
            gifGrid.appendChild(err);
            console.error("GIF API error:", res.status, data);
            return;
        }

        if (!more) gifGrid.innerHTML = "";

        const gifs = data.gifs || [];
        gifNextOffset = data.next || 0;
        gifHasMore = Boolean(data.hasMore);

        if (gifs.length === 0 && !more) {
            const empty = document.createElement("div");
            empty.className = "emoji-empty-hint";
            empty.textContent = "No GIFs found.";
            gifGrid.appendChild(empty);
            return;
        }

        gifs.forEach((gif) => {

            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "gif-item";
            btn.title = "Send GIF";

            const img = document.createElement("img");
            img.src = gif.preview || gif.url;
            img.alt = "GIF";
            img.loading = "lazy";
            img.referrerPolicy = "no-referrer";
            img.addEventListener("error", () => { btn.style.display = "none"; });

            btn.appendChild(img);
            btn.addEventListener("click", () => sendGif(gif.url));

            gifGrid.appendChild(btn);
        });

    } catch (err) {

        if (myToken !== gifRequestToken) return;

        gifLoading = false;
        console.error("GIF load failed:", err);
        if (more) return;

        gifGrid.innerHTML =
            '<div class="emoji-empty-hint">Couldn\'t load GIFs. Check your connection.</div>';
    }
}

if (gifGrid) {
    gifGrid.addEventListener("scroll", () => {
        if (gifGrid.scrollHeight - gifGrid.scrollTop - gifGrid.clientHeight < 250) {
            loadGifs(gifQuery, true);
        }
    });
}

if (gifSearch) {

    gifSearch.addEventListener("input", () => {

        clearTimeout(gifSearchDebounce);

        gifSearchDebounce = setTimeout(() => {
            loadGifs(gifSearch.value);
        }, 400);
    });
}

function sendGif(url) {

    if (!activeChat || !url) return;

    socket.emit(
        "chat-message",
        {
            toId: activeChat.id,
            attachment: {
                kind: "gif",
                url
            }
        }
    );

    closeEmojiPanel();
}


// ---- panel open/close + tab switching ----

function openEmojiPanel() {
    if (!emojiPanel) return;

    // only one composer popup at a time: close the attach (documents) menu
    const attachMenuEl = document.getElementById("attachMenu");
    if (attachMenuEl && !attachMenuEl.classList.contains("hidden")) {
        attachMenuEl.classList.add("hidden");
        if (attachBtn) attachBtn.setAttribute("aria-expanded", "false");
    }

    emojiPanel.classList.remove("hidden");
}

function closeEmojiPanel() {
    if (!emojiPanel) return;
    emojiPanel.classList.add("hidden");
}

if (emojiBtn) {

    emojiBtn.addEventListener("click", (e) => {

        e.stopPropagation();

        if (!emojiPanel) return;

        emojiPanel.classList.contains("hidden")
            ? openEmojiPanel()
            : closeEmojiPanel();
    });
}

document
    .querySelectorAll(".emoji-tab")
    .forEach((tab) => {

        tab.addEventListener("click", () => {

            document
                .querySelectorAll(".emoji-tab")
                .forEach((t) => t.classList.remove("active"));

            tab.classList.add("active");

            const target = tab.dataset.tab; // "emoji" | "stickers" | "gifs"

            if (emojiTabContent) emojiTabContent.classList.toggle("hidden", target !== "emoji");
            if (stickerTabContent) stickerTabContent.classList.toggle("hidden", target !== "stickers");
            if (gifTabContent) gifTabContent.classList.toggle("hidden", target !== "gifs");

            if (target === "gifs" && !gifsLoadedOnce) {
                gifsLoadedOnce = true;
                loadGifs("");
            }
        });
    });

if (emojiPanel) {
    // Stop any click that originates inside the panel from ever reaching
    // the document-level "click outside" listener below. This matters
    // because several inner click handlers (category/pack buttons, the
    // "Recent" grid refresh in insertEmoji) rebuild their own DOM on
    // click, which detaches the clicked element from the tree. A removed
    // node still finishes bubbling, but emojiPanel.contains(e.target)
    // would then wrongly report "false" and slam the panel shut.
    // Stopping propagation here, on the panel itself, sidesteps that
    // regardless of what any inner handler does to the DOM.
    emojiPanel.addEventListener("click", (e) => e.stopPropagation());
}

document.addEventListener("click", (e) => {

    if (
        emojiPanel &&
        !emojiPanel.classList.contains("hidden") &&
        !emojiPanel.contains(e.target) &&
        e.target !== emojiBtn &&
        !emojiBtn?.contains(e.target)
    ) {
        closeEmojiPanel();
    }
});


// ---- init ----

EMOJI_CATEGORIES[0].items = loadRecentEmoji().map((e) => [e, "recent"]);

renderEmojiGrid();
renderStickerCategoryBar();
renderActiveStickerPack();


let mediaRecorder =
    null;

let recordedChunks =
    [];

let recTimerHandle =
    null;

let recSeconds =
    0;


// ============================================================
// MEDIA ACCESS HELPERS (mic/camera — shared by voice notes and calls)
// ============================================================

function mediaDevicesAvailable() {

    return Boolean(
        navigator.mediaDevices &&
        navigator.mediaDevices.getUserMedia
    );

}


// Installed as a standalone app (added to home screen / installed
// PWA) rather than open in a normal browser tab. These don't have
// an address bar, so "check the site permission there" is wrong
// advice — the permission lives in the OS/device settings instead.
function isStandaloneApp() {
    return Boolean(
        (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
        (window.matchMedia && window.matchMedia("(display-mode: window-controls-overlay)").matches) ||
        window.navigator.standalone === true // iOS "Add to Home Screen"
    );
}

function blockedPermissionMessage() {

    return "Mic/camera are off for this app right now. You can still use everything else, and turn them on any time in your browser's site settings.";

}

function mediaErrorMessage(err) {

    if (!mediaDevicesAvailable()) {

        return "Camera/microphone access needs a secure connection. This works on localhost while testing, but needs https:// (not http://) once the site is live on a real domain.";

    }


    if (err && err.name === "NotAllowedError") {

        return blockedPermissionMessage();

    }


    if (err && err.name === "NotFoundError") {

        return "No microphone/camera was found on this device.";

    }


    if (err && err.name === "NotReadableError") {

        return "Your microphone/camera is already in use by another app.";

    }


    return "Could not access camera/microphone.";

}


// ------------------------------------------------------------
// Ask for mic + camera up front (one-time, on the first tap after
// signing in) so the browser's permission prompt appears right away
// and calls open with everything already allowed. Browsers only show
// the prompt from a real tap, and once someone taps Block (or
// dismisses it a few times) Chrome stops asking - so asking at a
// friendly moment, before any call, avoids ending up "blocked".
// It can't override a block that's already set; it skips those.
// ------------------------------------------------------------
let mediaUpfrontRequested = false;

function showMediaPrimer() {

    return new Promise((resolve) => {

        const overlay = document.createElement("div");
        overlay.className = "forgot-modal-overlay";
        overlay.style.zIndex = "99999";

        overlay.innerHTML = `
            <div class="forgot-modal">
                <h2>Ready for calls?</h2>
                <p>Allow your mic and camera so friends can hear and see you on calls. You'll get one quick prompt from your browser \u2014 tap Allow.</p>
                <button class="forgot-modal-submit primer-yes">Continue</button>
                <button class="modal-secondary-btn primer-no">Not now</button>
            </div>`;

        document.body.appendChild(overlay);

        overlay.querySelector(".primer-yes").addEventListener("click", () => {
            overlay.remove();
            resolve(true);
        });

        overlay.querySelector(".primer-no").addEventListener("click", () => {
            overlay.remove();
            resolve(false);
        });

    });

}

async function requestMediaAccessUpfront() {

    if (mediaUpfrontRequested || !mediaDevicesAvailable()) return;

    mediaUpfrontRequested = true;

    try {

        // already decided (allowed, or blocked) -> nothing useful to ask
        if (navigator.permissions && navigator.permissions.query) {

            const states = await Promise.all(
                ["microphone", "camera"].map(name =>
                    navigator.permissions.query({ name })
                        .then(r => r.state)
                        .catch(() => "unknown")
                )
            );

            if (states.every(st => st === "granted")) return;
            if (states.includes("denied")) return;

        }

        // only ever show our own explainer once; after "Not now" calls
        // still ask at the moment they're needed
        if (localStorage.getItem("siteChatMediaPrimerSeen")) return;
        localStorage.setItem("siteChatMediaPrimerSeen", "1");

        if (!(await showMediaPrimer())) return;

        let stream;

        try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
        } catch (err) {
            stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        }

        stream.getTracks().forEach(track => track.stop());

    } catch (err) {
        // blocked/dismissed - calls fall back gracefully (see getCallAudioStream)
    }

}

function armUpfrontMediaRequest() {

    const handler = () => {

        // wait until the user is actually signed in
        if (typeof me === "undefined" || !me) return;

        document.removeEventListener("pointerdown", handler, true);
        requestMediaAccessUpfront();

    };

    document.addEventListener("pointerdown", handler, true);

}

armUpfrontMediaRequest();


// Settings > "Turn on camera & mic": lets someone enable them any
// time, without having to start a call first.
const enableMediaBtn = document.getElementById("enableMediaBtn");

if (enableMediaBtn) {

    enableMediaBtn.addEventListener("click", async () => {

        if (!mediaDevicesAvailable()) {
            showNiceAlert(mediaErrorMessage(null), { title: "Camera & mic", icon: "fa-video" });
            return;
        }

        const request = async () => {
            try {
                return await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
            } catch (err) {
                return await navigator.mediaDevices.getUserMedia({ audio: true });
            }
        };

        try {

            const stream = await request();
            stream.getTracks().forEach(t => t.stop());

            showNiceAlert("Camera and mic are on. Calls will open with them ready.", { title: "Camera & mic", icon: "fa-video" });

        } catch (err) {

            const stream = await promptUnblockMedia(request);

            if (stream) {
                stream.getTracks().forEach(t => t.stop());
                showNiceAlert("Camera and mic are on. Calls will open with them ready.", { title: "Camera & mic", icon: "fa-video" });
            } else {
                showNiceAlert(blockedPermissionMessage(), { title: "Camera & mic", icon: "fa-video" });
            }

        }

    });

}



if (micBtn) {

    micBtn.addEventListener(
        "click",
        async () => {

            if (!activeChat) {
                return;
            }


            if (!mediaDevicesAvailable()) {

                showNiceAlert(mediaErrorMessage(null), { title: "Camera & mic", icon: "fa-video" });

                return;

            }


            try {

                const stream =
                    await navigator
                        .mediaDevices
                        .getUserMedia({
                            audio: HIGH_QUALITY_AUDIO_CONSTRAINTS
                        });


                startRecording(
                    stream
                );

            }

            catch (err) {

                const retried = await promptUnblockMedia(
                    () => navigator.mediaDevices.getUserMedia({
                        audio: HIGH_QUALITY_AUDIO_CONSTRAINTS
                    })
                );

                if (retried) startRecording(retried);
                else if (await mediaIsBlockedInBrowser()) offerPhoneRecorder();

            }

        }
    );

}


function startRecording(
    stream
) {

    recordedChunks =
        [];


    mediaRecorder =
        new MediaRecorder(
            stream
        );


    mediaRecorder.ondataavailable =
        (e) => {

            if (
                e.data.size > 0
            ) {

                recordedChunks.push(
                    e.data
                );

            }

        };


    mediaRecorder.start();


    recSeconds =
        0;


    if (recTimer) {

        recTimer.textContent =
            "0:00";

    }


    if (recordingBar) {

        recordingBar.classList.remove(
            "hidden"
        );

        recordingBar.classList.remove(
            "is-paused"
        );

    }


    if (pauseRecBtn) {

        pauseRecBtn.classList.remove(
            "is-paused"
        );

        pauseRecBtn.innerHTML =
            '<i class="fa-solid fa-pause"></i>';

        pauseRecBtn.title =
            "Pause recording";

    }


    if (composer) {

        composer.hidden =
            true;

    }


    startRecTimer();

}


// The timer only ticks while actively recording - pausing the
// recorder freezes it instead of letting it keep counting up, so
// the displayed duration always matches what actually gets sent.
function startRecTimer() {

    clearInterval(
        recTimerHandle
    );

    recTimerHandle =
        setInterval(
            () => {

                recSeconds++;


                const m =
                    Math.floor(
                        recSeconds / 60
                    );


                const s =
                    recSeconds % 60;


                if (recTimer) {

                    recTimer.textContent =
                        `${m}:${String(
                            s
                        ).padStart(
                            2,
                            "0"
                        )}`;

                }

            },
            1000
        );

}


function stopStream() {

    if (
        mediaRecorder &&
        mediaRecorder.stream
    ) {

        mediaRecorder.stream
            .getTracks()
            .forEach(
                track =>
                    track.stop()
            );

    }


    clearInterval(
        recTimerHandle
    );


    if (recordingBar) {

        recordingBar.classList.add(
            "hidden"
        );

        recordingBar.classList.remove(
            "is-paused"
        );

    }


    if (composer) {

        composer.hidden =
            false;

    }

}


if (cancelRecBtn) {

    cancelRecBtn.addEventListener(
        "click",
        () => {

            if (!mediaRecorder) {
                return;
            }


            mediaRecorder.onstop =
                () => {

                    stopStream();

                };


            // pause() must resolve before stop() on some browsers,
            // but calling stop() directly on a paused recorder is
            // fine too - this just guarantees we don't try to stop
            // an already-inactive recorder and throw.
            if (mediaRecorder.state !== "inactive") {

                mediaRecorder.stop();

            }


            recordedChunks =
                [];

        }
    );

}


// ============================================================
// PAUSE / RESUME RECORDING
// ============================================================

if (pauseRecBtn) {

    pauseRecBtn.addEventListener(
        "click",
        () => {

            if (
                !mediaRecorder ||
                mediaRecorder.state === "inactive"
            ) {
                return;
            }


            if (mediaRecorder.state === "recording") {

                mediaRecorder.pause();

                clearInterval(
                    recTimerHandle
                );


                if (recordingBar) {

                    recordingBar.classList.add(
                        "is-paused"
                    );

                }


                pauseRecBtn.classList.add(
                    "is-paused"
                );

                pauseRecBtn.innerHTML =
                    '<i class="fa-solid fa-microphone"></i>';

                pauseRecBtn.title =
                    "Resume recording";

            } else if (mediaRecorder.state === "paused") {

                mediaRecorder.resume();

                startRecTimer();


                if (recordingBar) {

                    recordingBar.classList.remove(
                        "is-paused"
                    );

                }


                pauseRecBtn.classList.remove(
                    "is-paused"
                );

                pauseRecBtn.innerHTML =
                    '<i class="fa-solid fa-pause"></i>';

                pauseRecBtn.title =
                    "Pause recording";

            }

        }
    );

}


if (stopRecBtn) {

    stopRecBtn.addEventListener(
        "click",
        () => {

            if (!mediaRecorder) {
                return;
            }


            mediaRecorder.onstop =
                async () => {

                    stopStream();


                    const blob =
                        new Blob(
                            recordedChunks,
                            {
                                type:
                                    "audio/webm"
                            }
                        );


                    const file =
                        new File(
                            [blob],
                            `voice-note-${Date.now()}.webm`,
                            {
                                type:
                                    "audio/webm"
                            }
                        );


                    await uploadAndSend(
                        file,
                        "audio",
                        { viewOnce: voiceViewOnceFlag() }
                    );

                };


            // A paused MediaRecorder can still be stopped directly -
            // this lets "Send" work whether the user is actively
            // recording or currently paused.
            if (mediaRecorder.state !== "inactive") {

                mediaRecorder.stop();

            }

        }
    );

}


// ============================================================
// WEBRTC
// ============================================================

const rtcConfig = {

    iceServers: [
        {
            urls:
                "stun:stun.l.google.com:19302"
        },
        {
            urls:
                "stun:stun1.l.google.com:19302"
        },
        {
            urls:
                "stun:stun2.l.google.com:19302"
        },
        {
            urls:
                "stun:stun.cloudflare.com:3478"
        },
        // STUN alone can't get through every network — some
        // routers/firewalls (common on mobile data or locked-down
        // corporate networks) block direct peer-to-peer connections
        // entirely, even with STUN. When that happens the call used
        // to "connect" (offer/answer/signaling all succeed) but no
        // audio or video would ever arrive — that was the main cause
        // of calls ringing through with no sound. A TURN server (a
        // relay) fixes it by routing media through a server instead
        // of trying to go directly between the two browsers.
        //
        // The entries below are a free public TURN relay (Open
        // Relay Project) so calls work out of the box. It's fine for
        // testing, but it's shared/rate-limited — for production,
        // swap these credentials for your own TURN provider (Twilio,
        // Metered, Xirsys) or a self-hosted coturn server.
        {
            urls: "turn:openrelay.metered.ca:80",
            username: "openrelayproject",
            credential: "openrelayproject"
        },
        {
            urls: "turn:openrelay.metered.ca:443",
            username: "openrelayproject",
            credential: "openrelayproject"
        },
        {
            urls: "turn:openrelay.metered.ca:443?transport=tcp",
            username: "openrelayproject",
            credential: "openrelayproject"
        }
    ],

    // Ask the browser to also try relay candidates proactively
    // rather than only as a last resort — makes the TURN fallback
    // above actually kick in reliably on restrictive networks.
    iceCandidatePoolSize: 4

};


// Plain `audio: true` leaves echo cancellation/noise suppression/gain
// control up to browser defaults, and lets the mic pick whatever
// sample rate it wants - both are common reasons a call is "audible
// but not clear". Asking for these explicitly gets a cleaner, more
// consistent signal on both ends.
//
// Echo (especially the kind that gets worse as call/speaker volume
// goes up) happens when the mic re-picks-up sound coming out of the
// phone's own speaker - loudspeaker/hands-free mode makes this much
// more likely the louder it plays. `echoCancellation: true` is the
// main defense; using the `{ ideal: true }` form (rather than a bare
// boolean) asks the browser to satisfy it more strongly if at all
// possible instead of silently falling back to defaults. The
// "goog*" keys are non-standard but still read by Chromium-based
// mobile browsers/WebViews (a large share of Android phones) and
// enable a more aggressive echo canceller there; unsupported keys
// are simply ignored elsewhere, so this is safe everywhere.
const HIGH_QUALITY_AUDIO_CONSTRAINTS = {
    echoCancellation: { ideal: true },
    noiseSuppression: { ideal: true },
    autoGainControl: { ideal: true },
    channelCount: 1
};

// `{ ideal: true }` above still lets the browser silently connect the
// call with echo cancellation OFF if it decides not to honor it -
// which is exactly when people hear a lot of echo (typically
// speakerphone/hands-free, where the mic re-picks-up the call's own
// audio from the speaker). This stricter version asks for it as a
// hard requirement instead, so the browser is forced to actually
// turn it on. It only gets used for calls (see getCallAudioStream
// below), with an automatic fallback to the softer version above if
// a device genuinely can't satisfy it - so a rare device that lacks
// hardware AEC still gets a call instead of a hard failure.
const STRICT_AUDIO_CONSTRAINTS = {
    ...HIGH_QUALITY_AUDIO_CONSTRAINTS,
    echoCancellation: { exact: true },
    noiseSuppression: { exact: true },
    autoGainControl: { exact: true }
};

// Requests mic (and, for video calls, camera) access for a call,
// trying to force real echo cancellation on first and only relaxing
// that requirement if the device can't actually provide it.
async function getCallAudioStream(callType) {

    const wantVideo =
        callType === "video";

    const tryGet = async (constraints) => {

        try {

            return await navigator.mediaDevices.getUserMedia({
                audio: STRICT_AUDIO_CONSTRAINTS,
                ...constraints
            });

        } catch (err) {

            // exact echoCancellation/noiseSuppression/autoGainControl
            // isn't something this particular mic/browser can guarantee -
            // relax to a soft preference instead of failing
            if (
                err &&
                (
                    err.name === "OverconstrainedError" ||
                    err.name === "ConstraintNotSatisfiedError"
                )
            ) {

                return await navigator.mediaDevices.getUserMedia({
                    audio: HIGH_QUALITY_AUDIO_CONSTRAINTS,
                    ...constraints
                });

            }

            throw err;

        }

    };

    callMediaNotice = "";

    // 1) full request (mic, plus camera for video calls)
    try {
        return await tryGet({ video: wantVideo });
    } catch (err) { /* fall through to fallbacks */ }

    // 2) camera blocked/missing on a video call -> pop the Allow
    // prompt for the camera; if it still isn't allowed, keep the call
    // going with audio only
    if (wantVideo) {

        let audioOnly = null;

        try {
            audioOnly = await tryGet({ video: false });
        } catch (err) { /* mic blocked too - handled in step 3 */ }

        if (audioOnly) {

            const withCamera = await promptUnblockMedia(
                () => tryGet({ video: true })
            );

            if (withCamera) {
                audioOnly.getTracks().forEach(t => t.stop());
                return withCamera;
            }

            callMediaNotice = "Your camera is off, so this call is audio only.";
            return audioOnly;

        }

    }

    // 3) mic blocked too -> pop an "Allow mic & camera" prompt first
    // (retries the browser permission request right when tapped); only
    // if that doesn't work do we let the call connect listen-only
    // instead of refusing it outright
    const retried = await promptUnblockMedia(async () => {
        try {
            return await tryGet({ video: wantVideo });
        } catch (err) {
            if (wantVideo) return await tryGet({ video: false });
            throw err;
        }
    });

    if (retried) return retried;

    callMediaNotice =
        "Your mic is off, so others can't hear you yet. You can still hear them.";

    return new MediaStream();

}

// Pop-up shown when a call can't get the mic: an "Allow" button that
// re-runs the browser's permission request the moment it's tapped
// (this is what makes the browser show its Allow prompt again when
// it's allowed to), plus the exact steps if the phone still refuses.
// Resolves with a stream if it worked, or null to continue without.
async function mediaIsBlockedInBrowser() {

    if (!navigator.permissions || !navigator.permissions.query) return false;

    for (const name of ["microphone", "camera"]) {
        try {
            const result = await navigator.permissions.query({ name });
            if (result.state === "denied") return true;
        } catch (e) { /* not supported for this one - treat as not blocked */ }
    }

    return false;

}

function promptUnblockMedia(requestOnce) {

    return new Promise(async (resolve) => {

        // If the browser has this stored as Block, it will never show the
        // Allow prompt again, so a pop-up would only be a dead end. Skip
        // it and let the caller carry on (audio-only / listen-only).
        if (await mediaIsBlockedInBrowser()) {
            showMediaBlockedHelp("Camera & mic", true);
            resolve(null);
            return;
        }

        const overlay = document.createElement("div");
        overlay.className = "forgot-modal-overlay";
        overlay.style.zIndex = "99999";

        overlay.innerHTML = `
            <div class="forgot-modal">
                <h2>Turn on mic &amp; camera</h2>
                <p class="unblock-text">So people can hear and see you on this call.</p>
                <button class="forgot-modal-submit unblock-allow">Allow</button>
                <button class="modal-secondary-btn unblock-skip">Not now</button>
            </div>`;

        document.body.appendChild(overlay);

        const text = overlay.querySelector(".unblock-text");
        const allowBtn = overlay.querySelector(".unblock-allow");
        const skipBtn = overlay.querySelector(".unblock-skip");

        const finish = (stream) => {
            overlay.remove();
            resolve(stream || null);
        };

        skipBtn.addEventListener("click", () => finish(null));

        allowBtn.addEventListener("click", async () => {

            allowBtn.disabled = true;

            try {

                finish(await requestOnce());

            } catch (err) {

                // declined or unavailable - no lecture, just carry on
                finish(null);

            }

        });

    });

}

// PHONE FIX (added): when the browser has the mic/camera on Block it
// never shows an Allow prompt again, and the code above then skipped
// silently. This wraps it so the person is told exactly how to turn it
// back on. Everything above still runs exactly as before.
const promptUnblockMediaBase = promptUnblockMedia;
promptUnblockMedia = async function (requestOnce) {
    try {
        if (await mediaIsBlockedInBrowser()) showMediaBlockedHelp("Microphone or camera", false);
    } catch (e) {}
    return promptUnblockMediaBase(requestOnce);
};
// Set by getCallAudioStream when it had to fall back; shown once the
// call screen is up (see notifyCallMediaLimited).
let callMediaNotice = "";

function notifyCallMediaLimited() {

    if (!callMediaNotice) return;

    const msg = callMediaNotice;
    callMediaNotice = "";

    setTimeout(() => {
        showNiceAlert(msg, { title: "Call connected", icon: "fa-microphone-slash" });
    }, 600);

}

// The Opus codec defaults to a fairly low bitrate (often ~24-32kbps)
// unless the SDP explicitly asks for more - that's the other big
// contributor to calls that connect fine but sound muffled/thin.
// This rewrites the audio line's fmtp params to raise the ceiling
// and turn on a couple of quality-friendly Opus options, right
// before each offer/answer is set as the local description.
function boostAudioQuality(description) {

    if (!description || !description.sdp) return description;

    let sdp = description.sdp;

    // find the opus payload type from the rtpmap line, then extend
    // (or add) its fmtp line with higher-bitrate params
    const opusMatch = sdp.match(/a=rtpmap:(\d+) opus\/48000/);

    if (opusMatch) {

        const payloadType = opusMatch[1];
        const fmtpRegex = new RegExp(`a=fmtp:${payloadType} (.*)`);

        if (fmtpRegex.test(sdp)) {

            sdp = sdp.replace(
                fmtpRegex,
                (match, params) => {

                    const extra =
                        "maxaveragebitrate=128000;stereo=0;useinbandfec=1;maxplaybackrate=48000";

                    return `a=fmtp:${payloadType} ${params};${extra}`;

                }
            );

        } else {

            sdp = sdp.replace(
                opusMatch[0],
                `${opusMatch[0]}\r\na=fmtp:${payloadType} maxaveragebitrate=128000;stereo=0;useinbandfec=1;maxplaybackrate=48000`
            );

        }

    }

    return new RTCSessionDescription({
        type: description.type,
        sdp
    });

}


let pc =
    null;

let localStream =
    null;

let callPartnerId =
    null;

let pendingOffer =
    null;

// same idea as pendingOffer, but for a group-call ring (either a
// fresh group call rung from a group chat, or someone adding us to
// an already-running call) - kept separate so the accept/decline
// buttons on the shared incoming-call screen know which flow to run
let pendingGroupInvite =
    null;

// which chat (1:1 partner id, or group id) the current call belongs
// to - lets the in-chat "call in progress" banner know whether to
// show itself for the chat that's currently open
let activeCallChatId =
    null;

// tracked globally (not just as a local var inside startCall/accept)
// so the record/share-screen buttons know what kind of call is live
let currentCallType =
    null;

// whether incoming call audio is currently audible - toggled by the
// speaker button, and applied to any group-call tile created while
// it's switched off so a late joiner doesn't get an unmuted surprise
let speakerOn = true;

// the original camera video track, kept aside while screen sharing
// so we can switch back to it when the share ends
let cameraTrack =
    null;

let screenShareStream =
    null;

// ICE candidates can arrive over the socket before this side even
// has a RTCPeerConnection yet - most commonly on the callee's end,
// since candidates start trickling from the caller the instant the
// call starts ringing, but the callee doesn't create its `pc` until
// they actually click Accept. Any candidate that shows up in that
// window used to just be silently dropped (no pc to add it to),
// which starves the connection of routing info and is why calls
// would often connect one side but fail/hang on the other. Queue
// them here instead, and flush the queue once pc exists AND the
// remote description has been applied (addIceCandidate requires
// that on some browsers).
let pendingIceCandidates =
    [];

// ============================================================
// MINIMIZE / FLOATING CALL BUBBLE
//
// Lets someone step away from the full-screen call UI (to read a
// chat, check another group, etc.) without hanging up. The call
// itself (pc / localStream / everything above) is left completely
// alone - this only toggles which element is visible.
// ============================================================

let isCallMinimized = false;
let callTimerInterval = null;
let callTimerStartedAt = null;

// ------------------------------------------------------------
// RECONNECT HANDLING
//
// oniceconnectionstatechange used to flip straight to showing
// "Reconnecting..." the instant the ICE state said "disconnected",
// and then just sit there forever with nothing actually trying to
// fix it - "disconnected" on its own doesn't retry anything, it's
// only a status label. Two problems that caused in practice:
//
//  1. A call that's actually fine can dip into "disconnected" for a
//     fraction of a second right as it's being set up (normal churn
//     while ICE finishes picking a candidate pair) - that briefly
//     showed "Reconnecting..." on a call that was never broken.
//  2. A call that's genuinely stuck stayed stuck, because nothing
//     ever attempted an ICE restart - "Reconnecting..." was really
//     just "disconnected, permanently, forever".
//
// reconnectGraceTimer delays the "Reconnecting..." label so a quick
// blip never shows it, and iceRestartInFlight guards against firing
// more than one restart attempt at the same time.
// ------------------------------------------------------------
let reconnectGraceTimer = null;
let iceRestartInFlight = false;

function clearReconnectGraceTimer() {
    if (reconnectGraceTimer) {
        clearTimeout(reconnectGraceTimer);
        reconnectGraceTimer = null;
    }
}

// Actually tries to fix a stuck call instead of just labeling it
// broken - re-does the offer/answer exchange with iceRestart:true,
// over its own signaling events (call-renegotiate-offer/answer) so
// it can never be mistaken for a brand new incoming call.
async function attemptIceRestart(conn) {

    if (
        iceRestartInFlight ||
        !conn ||
        !callPartnerId ||
        conn.signalingState === "closed"
    ) {
        return;
    }

    iceRestartInFlight = true;

    try {

        const offer =
            await conn.createOffer({ iceRestart: true });

        await conn.setLocalDescription(
            boostAudioQuality(offer)
        );

        socket.emit(
            "call-renegotiate-offer",
            {
                toId: callPartnerId,
                offer: conn.localDescription
            }
        );

    } catch (err) {

        console.error("ICE restart error:", err);
        iceRestartInFlight = false;

    }

}

// ============================================================
// MULTI-PARTY (GROUP) CALLING
//
// The original 1:1 call above (pc / callPartnerId / remoteVideo /
// localVideo) is left completely untouched - it keeps working
// exactly as it always did. Everything below is additive: extra
// peer connections to any additional participants, rendered as
// extra tiles alongside the original call UI. This is what powers
// both "Add participant" during an ordinary call, and a real
// group call started from a group chat.
// ============================================================

// call id shared by every participant currently on the call,
// whether it started as a 1:1 call or a group call
let activeCallId = null;

// everyone we know is on the current call (including ourselves),
// id -> { name }. Used to tell a newly-added person who to
// connect to, and to know who's already in the call so we don't
// invite the same person twice.
let myParticipants = new Map();

// extra peer connections beyond the original 1:1 `pc`, id -> { pc, name }
let groupPeers = new Map();

// same idea as pendingIceCandidates above, but per extra peer
let pendingGroupIce = new Map();

function genCallId(prefix) {
    return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

async function flushPendingGroupIce(peerId) {

    const entry = groupPeers.get(peerId);
    if (!entry) return;

    const queued = pendingGroupIce.get(peerId) || [];
    pendingGroupIce.set(peerId, []);

    for (const candidate of queued) {

        try {
            await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
        } catch (err) {
            console.error("Queued group-call ICE candidate error:", err);
        }
    }
}

// Creates the peer connection WE initiate toward an existing
// participant (used when we're the one joining/being added).
async function connectToGroupPeer(peerId, peerName, callId) {

    if (groupPeers.has(peerId) || !localStream) return;

    const conn = new RTCPeerConnection(rtcConfig);
    groupPeers.set(peerId, { pc: conn, name: peerName || "Participant" });

    localStream.getTracks().forEach(track => conn.addTrack(track, localStream));

    conn.onicecandidate = (e) => {
        if (e.candidate) {
            socket.emit("group-peer-ice", { toId: peerId, callId, candidate: e.candidate });
        }
    };

    conn.ontrack = (e) => {
        showGroupPeerTile(peerId, peerName || "Participant", e.streams[0]);
    };

    conn.oniceconnectionstatechange = () => {
        if (["disconnected", "failed", "closed"].includes(conn.iceConnectionState)) {
            removeGroupPeerTile(peerId);
        }
    };

    const offer = await conn.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: currentCallType === "video" });
    await conn.setLocalDescription(boostAudioQuality(offer));

    socket.emit("group-peer-offer", { toId: peerId, callId, offer: conn.localDescription });
}

function ensureCallTilesGrid() {

    let grid = document.getElementById("callParticipantsGrid");

    if (!grid) {

        const win = document.querySelector(".call-window");
        if (!win) return null;

        grid = document.createElement("div");
        grid.id = "callParticipantsGrid";
        grid.className = "call-participants-grid hidden";

        const controls = win.querySelector(".call-controls");
        if (controls) win.insertBefore(grid, controls);
        else win.appendChild(grid);
    }

    return grid;
}

function showGroupPeerTile(peerId, name, stream) {

    const grid = ensureCallTilesGrid();
    if (!grid) return;

    grid.classList.remove("hidden");

    let tile = document.getElementById("callTile-" + peerId);

    if (!tile) {

        tile = document.createElement("div");
        tile.className = "call-tile";
        tile.id = "callTile-" + peerId;
        tile.innerHTML =
            '<div class="call-tile-avatar"><div class="call-tile-avatar-circle"></div></div>' +
            '<video autoplay playsinline></video><span class="call-tile-name"></span>';

        grid.appendChild(tile);
    }

    const nameEl = tile.querySelector(".call-tile-name");
    if (nameEl) nameEl.textContent = name;

    // fill in the picture once - it doesn't change for the life of
    // this tile, no need to redo it on every track update
    const avatarCircle = tile.querySelector(".call-tile-avatar-circle");
    if (avatarCircle && !avatarCircle.dataset.filled) {
        avatarCircle.innerHTML = avatarMarkup(name, getUserAvatar(peerId));
        avatarCircle.dataset.filled = "1";
    }

    const videoEl = tile.querySelector("video");

    // deliberately never muted - this is someone else's audio, not
    // our own. Only our own local preview is ever muted (see the
    // `muted` attribute on #localVideo), which is also what keeps a
    // group call from feeding back into itself.
    if (videoEl && videoEl.srcObject !== stream) {
        videoEl.srcObject = stream;
        videoEl.volume = speakerOn ? 1 : QUIET_VOLUME;
        videoEl.play().catch(() => {});
    }

    // show the picture instead of a blank/black box whenever this
    // participant has no live video track (voice call, or their
    // camera's off) - re-checked on every track update so a tile
    // flips to their real video the moment they turn their camera on
    const hasLiveVideo =
        !!stream &&
        stream.getVideoTracks().some(t => t.enabled && t.readyState === "live");

    tile.classList.toggle("audio-only", !hasLiveVideo);
}

function removeGroupPeerTile(peerId) {

    const tile = document.getElementById("callTile-" + peerId);
    if (tile && tile.parentNode) tile.parentNode.removeChild(tile);

    const entry = groupPeers.get(peerId);
    if (entry) {
        try { entry.pc.close(); } catch (err) {}
        groupPeers.delete(peerId);
    }

    pendingGroupIce.delete(peerId);
    myParticipants.delete(peerId);
}

function resetGroupCallState() {

    // notify everyone who's part of this call - not just the peers
    // we've actually finished connecting to. Someone who was invited
    // but hasn't answered yet (still on their own ringing screen)
    // never got a peer connection in `groupPeers`, so if we only
    // told already-connected peers "bye", anyone still ringing would
    // be left ringing forever after we hang up.
    if (activeCallId) {

        Array.from(myParticipants.keys())
            .filter(id => me && id !== me.id)
            .forEach(id => {
                try {
                    socket.emit("group-peer-bye", { toId: id, callId: activeCallId });
                } catch (err) {}
            });
    }

    groupPeers.forEach((entry) => {
        try { entry.pc.close(); } catch (err) {}
    });

    groupPeers.clear();
    pendingGroupIce.clear();
    myParticipants.clear();
    activeCallId = null;

    const grid = document.getElementById("callParticipantsGrid");
    if (grid) grid.innerHTML = "";

    const picker = document.getElementById("addParticipantPicker");
    if (picker) picker.classList.add("hidden");

    if (addParticipantBtn) addParticipantBtn.hidden = true;
}

function openAddParticipantPicker() {

    const win = document.querySelector(".call-window");
    if (!win) return;

    let picker = document.getElementById("addParticipantPicker");

    if (!picker) {
        picker = document.createElement("div");
        picker.id = "addParticipantPicker";
        picker.className = "add-participant-picker hidden";
        win.appendChild(picker);
    }

    const candidates =
        Object.values(usersOnline)
            .filter(u => !myParticipants.has(u.id));

    picker.innerHTML = `
        <div class="add-participant-picker-head">
            <strong>Add to call</strong>
            <button type="button" id="closeAddParticipantPicker" aria-label="Close">
                <i class="fa-solid fa-xmark"></i>
            </button>
        </div>
        <div class="add-participant-picker-list">
            ${
                candidates.length
                    ? candidates.map(u => `
                        <button type="button" class="add-participant-item" data-id="${u.id}">
                            ${u.name}
                        </button>
                    `).join("")
                    : '<div class="add-participant-empty">No one else is online right now.</div>'
            }
        </div>
    `;

    picker.classList.remove("hidden");

    const closeBtn = document.getElementById("closeAddParticipantPicker");
    if (closeBtn) closeBtn.addEventListener("click", () => picker.classList.add("hidden"));

    picker.querySelectorAll(".add-participant-item").forEach(btn => {

        btn.addEventListener("click", () => {

            const id = btn.dataset.id;
            const user = usersOnline[id];

            inviteToCall(id, user ? user.name : "Participant");
            picker.classList.add("hidden");
        });
    });
}

function inviteToCall(targetId, targetName, meta = {}) {

    if (!activeCallId || !targetId || myParticipants.has(targetId)) return;

    const participantIds = Array.from(myParticipants.keys());

    const participantNames =
        participantIds.map(id => (myParticipants.get(id) || {}).name || "");

    socket.emit("call-add-participant", {
        toId: targetId,
        callId: activeCallId,
        callType: currentCallType || "audio",
        participantIds,
        participantNames,
        // when this invite is really "a group call just started ringing"
        // (as opposed to someone being added mid-call), the ring screen
        // shows the group instead of naming whoever happened to tap
        // "call" first - see call-add-invite below
        isGroupCall: !!meta.isGroupCall,
        groupName: meta.groupName || null,
        groupId: meta.groupId || null
    });

    // optimistic - if they decline, "call-add-declined" removes them again
    myParticipants.set(targetId, { name: targetName });
}

if (addParticipantBtn) {
    addParticipantBtn.addEventListener("click", openAddParticipantPicker);
}

socket.on("call-add-invite", ({ fromId, fromName, callId, callType, participantIds, participantNames, isGroupCall, groupName, groupId } = {}) => {

    if (!fromId || !callId) return;

    const namesById = {};
    (participantIds || []).forEach((id, i) => { namesById[id] = (participantNames || [])[i] || "Someone"; });

    const roster = (participantIds || []).filter(id => me && id !== me.id);

    pendingGroupInvite = {
        fromId,
        fromName,
        callId,
        callType,
        roster,
        namesById,
        groupId: isGroupCall ? (groupId || null) : null,
        groupName: isGroupCall ? (groupName || null) : null
    };

    if (isGroupCall) {

        // a real group call ringing everyone at once - shown like
        // WhatsApp's group call screen: the group, not an individual
        // caller's name
        showIncomingCallScreen(
            groupName || "Group Call",
            `Incoming ${callType === "video" ? "video" : "voice"} call`,
            avatarMarkup(groupName || "Group Call", getGroupAvatar(groupId))
        );

    } else {

        const rosterNames =
            roster.map(id => namesById[id] || "Someone").filter(Boolean);

        showIncomingCallScreen(
            "Incoming Call",
            `${fromName || "Someone"} wants to add you to a ${callType === "video" ? "video" : "voice"} call` +
            (rosterNames.length ? ` with ${rosterNames.join(", ")}` : ""),
            avatarMarkup(fromName || "Someone", getUserAvatar(fromId))
        );
    }
});

async function acceptGroupInvite() {

    if (!pendingGroupInvite) return;

    const { fromId, callId, callType, roster, namesById, groupId, groupName } = pendingGroupInvite;

    pendingGroupInvite = null;
    hideIncomingCallScreen();

    if (!mediaDevicesAvailable()) {
        showNiceAlert(mediaErrorMessage(null), { title: "Camera & mic", icon: "fa-video" });
        socket.emit("call-add-decline", { toId: fromId, callId });
        return;
    }

    try {
        localStream = await getCallAudioStream(callType);
        notifyCallMediaLimited();
    } catch (err) {
        showNiceAlert(mediaErrorMessage(err), { title: "Camera & mic", icon: "fa-video" });
        socket.emit("call-add-decline", { toId: fromId, callId });
        return;
    }

    currentCallType = callType;
    cameraTrack = callType === "video" ? (localStream.getVideoTracks()[0] || null) : null;
    activeCallId = callId;
    activeCallChatId = groupId || null;

    myParticipants = new Map();
    if (me) myParticipants.set(me.id, { name: me.name });
    roster.forEach(id => myParticipants.set(id, { name: namesById[id] || "Participant" }));

    showCallUI(
        callType,
        "Connecting...",
        groupId ? avatarMarkup(groupName || "Group", getGroupAvatar(groupId)) : null
    );

    roster.forEach(id => connectToGroupPeer(id, namesById[id] || "Participant", callId));
}

socket.on("call-add-declined", ({ fromId, callId } = {}) => {

    if (callId !== activeCallId) return;
    myParticipants.delete(fromId);

    // if we're the one who started this call and everyone we invited
    // has now declined (nobody ever connected either), don't leave
    // ourselves stuck in a call screen with no one else on it
    if (groupPeers.size === 0 && myParticipants.size <= 1 && callStatusText) {
        callStatusText.textContent = "No one answered";
        setTimeout(() => {
            if (activeCallId === callId) endCallCleanup();
        }, 1500);
    }
});

// Someone we're already on a call with is sending us their offer -
// either because they're the newcomer connecting to us, or because
// they're an existing peer we haven't directly connected to yet.
socket.on("group-peer-offer", async ({ fromId, fromName, callId, offer } = {}) => {

    if (!fromId || !offer || callId !== activeCallId || !localStream) return;

    let entry = groupPeers.get(fromId);

    if (!entry) {

        const conn = new RTCPeerConnection(rtcConfig);
        entry = { pc: conn, name: fromName || "Participant" };
        groupPeers.set(fromId, entry);

        localStream.getTracks().forEach(track => conn.addTrack(track, localStream));

        conn.onicecandidate = (e) => {
            if (e.candidate) {
                socket.emit("group-peer-ice", { toId: fromId, callId, candidate: e.candidate });
            }
        };

        conn.ontrack = (e) => showGroupPeerTile(fromId, entry.name, e.streams[0]);

        conn.oniceconnectionstatechange = () => {
            if (["disconnected", "failed", "closed"].includes(conn.iceConnectionState)) {
                removeGroupPeerTile(fromId);
            }
        };
    }

    myParticipants.set(fromId, { name: entry.name });

    await entry.pc.setRemoteDescription(new RTCSessionDescription(offer));
    await flushPendingGroupIce(fromId);

    const answer = await entry.pc.createAnswer();
    await entry.pc.setLocalDescription(boostAudioQuality(answer));

    socket.emit("group-peer-answer", { toId: fromId, callId, answer: entry.pc.localDescription });
});

socket.on("group-peer-answer", async ({ fromId, callId, answer } = {}) => {

    if (callId !== activeCallId) return;

    const entry = groupPeers.get(fromId);
    if (!entry || !answer) return;

    await entry.pc.setRemoteDescription(new RTCSessionDescription(answer));
    await flushPendingGroupIce(fromId);
});

socket.on("group-peer-ice", async ({ fromId, callId, candidate } = {}) => {

    if (callId !== activeCallId || !candidate) return;

    const entry = groupPeers.get(fromId);

    if (!entry || !entry.pc.remoteDescription || !entry.pc.remoteDescription.type) {

        if (!pendingGroupIce.has(fromId)) pendingGroupIce.set(fromId, []);
        pendingGroupIce.get(fromId).push(candidate);
        return;
    }

    try {
        await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (err) {
        console.error("group-peer-ice error:", err);
    }
});

socket.on("group-peer-bye", ({ fromId, callId } = {}) => {

    // we might still be on the ringing screen for this exact call
    // (invited, never accepted/connected yet) - if the caller hangs
    // up before we answer, dismiss the ring instead of leaving it
    // stuck forever.
    if (pendingGroupInvite && pendingGroupInvite.callId === callId && pendingGroupInvite.fromId === fromId) {
        pendingGroupInvite = null;
        hideIncomingCallScreen();
        return;
    }

    if (callId !== activeCallId) return;

    removeGroupPeerTile(fromId);

    // if that was the last other person on the call (no more group
    // peers, and this isn't a 1:1 call still going with its own
    // `pc`), the call is effectively over for us too - close our own
    // screen instead of sitting alone in an empty call.
    const onlySelfLeft =
        groupPeers.size === 0 &&
        !pc &&
        myParticipants.size <= 1;

    if (onlySelfLeft) {
        endCallCleanup();
    }
});

async function flushPendingIceCandidates() {

    if (
        !pc ||
        !pc.remoteDescription ||
        !pc.remoteDescription.type
    ) {
        return;
    }


    const queued =
        pendingIceCandidates;

    pendingIceCandidates =
        [];


    for (const candidate of queued) {

        try {

            await pc.addIceCandidate(
                new RTCIceCandidate(
                    candidate
                )
            );

        }

        catch (err) {

            console.error(
                "Queued ICE candidate error:",
                err
            );

        }

    }

}


if (audioCallBtn) {

    audioCallBtn.addEventListener(
        "click",
        () =>
            activeChat && activeChat.isGroup
                ? startGroupCallFromGroup("audio")
                : startCall("audio")
    );

}


if (videoCallBtn) {

    videoCallBtn.addEventListener(
        "click",
        () =>
            activeChat && activeChat.isGroup
                ? startGroupCallFromGroup("video")
                : startCall("video")
    );

}

// Rings every online member of the currently-open group at once,
// using the exact same "add participant" mesh mechanism as adding
// someone mid-call - a group call is really just several people
// added to the same call in quick succession.
async function startGroupCallFromGroup(callType) {

    if (!activeChat || !activeChat.isGroup) return;

    if (!mediaDevicesAvailable()) {
        showNiceAlert(mediaErrorMessage(null), { title: "Camera & mic", icon: "fa-video" });
        return;
    }

    try {
        localStream = await getCallAudioStream(callType);
        notifyCallMediaLimited();
    } catch (err) {
        showNiceAlert(mediaErrorMessage(err), { title: "Camera & mic", icon: "fa-video" });
        return;
    }

    currentCallType = callType;
    cameraTrack = callType === "video" ? (localStream.getVideoTracks()[0] || null) : null;
    activeCallId = genCallId("c");
    activeCallChatId = activeChat.id;
    myParticipants = new Map([[me.id, { name: me.name }]]);

    showCallUI(
        callType,
        `Calling ${activeChat.name}...`,
        avatarMarkup(activeChat.name, getGroupAvatar(activeChat.id))
    );

    const members =
        (activeChat.memberIds || [])
            .filter(id => id !== me.id && usersOnline[id]);

    members.forEach(id => inviteToCall(id, usersOnline[id].name, {
        isGroupCall: true,
        groupName: activeChat.name,
        groupId: activeChat.id
    }));
}


async function startCall(
    callType
) {

    if (!activeChat) {
        return;
    }


    callPartnerId =
        activeChat.id;


    if (!mediaDevicesAvailable()) {

        showNiceAlert(mediaErrorMessage(null), { title: "Camera & mic", icon: "fa-video" });

        callPartnerId = null;
        return;

    }


    try {

        localStream =
            await getCallAudioStream(
                callType
            );
        notifyCallMediaLimited();

    }

    catch (err) {

        showNiceAlert(mediaErrorMessage(err), { title: "Camera & mic", icon: "fa-video" });

        return;

    }


    currentCallType =
        callType;

    cameraTrack =
        callType === "video"
            ? localStream.getVideoTracks()[0] || null
            : null;


    showCallUI(
        callType,
        `Calling ${activeChat.name}...`,
        avatarMarkup(activeChat.name, getUserAvatar(activeChat.id))
    );


    pc =
        createPeerConnection();


    localStream
        .getTracks()
        .forEach(
            track =>
                pc.addTrack(
                    track,
                    localStream
                )
        );


    const offer =
        await pc.createOffer({
            offerToReceiveAudio: true,
            offerToReceiveVideo: callType === "video"
        });


    await pc.setLocalDescription(
        boostAudioQuality(offer)
    );


    socket.emit(
        "call-user",
        {
            toId:
                callPartnerId,
            offer:
                pc.localDescription,
            callType
        }
    );

    // ringback ("brrring") plays on our end for as long as the other
    // side hasn't answered - stopped by call-answer (they picked up),
    // call-rejected (they declined), or endCallCleanup's safety net
    // (we hang up first / call-ended)
    startRingtoneLoop();

    // seed the multi-party call state so "Add participant" works on
    // an otherwise ordinary 1:1 call too - see the MULTI-PARTY
    // (GROUP) CALLING section further down
    activeCallId = genCallId("c");
    activeCallChatId = callPartnerId;
    myParticipants = new Map([
        [me.id, { name: me.name }],
        [callPartnerId, { name: activeChat.name }]
    ]);

}


// ============================================================
// PEER CONNECTION
// ============================================================

function createPeerConnection() {

    const conn =
        new RTCPeerConnection(
            rtcConfig
        );


    conn.onicecandidate =
        (e) => {

            if (
                e.candidate &&
                callPartnerId
            ) {

                socket.emit(
                    "ice-candidate",
                    {
                        toId:
                            callPartnerId,
                        candidate:
                            e.candidate
                    }
                );

            }

        };


    conn.ontrack =
        (e) => {

            if (remoteVideo) {

                if (remoteVideo.srcObject !== e.streams[0]) {

                    remoteVideo.srcObject =
                        e.streams[0];

                }


                // Some browsers block autoplay of media that has sound
                // unless it's muted, even right after a call is accepted.
                // If that happens the <video> just sits there silently
                // with no error - which looks exactly like "the call
                // connects but I can't hear them". Force playback, and
                // if the browser still refuses, fall back to a brief
                // muted-then-unmuted play (allowed almost everywhere)
                // instead of staying silent forever.
                const playPromise = remoteVideo.play();

                if (playPromise && typeof playPromise.catch === "function") {

                    playPromise.catch(() => {

                        remoteVideo.muted = true;

                        remoteVideo.play()
                            .then(() => { remoteVideo.muted = false; })
                            .catch(() => {});

                    });

                }

            }

            // NOTE: deliberately not setting "Connected" here. ontrack
            // fires once the SDP negotiation creates a receiver, which
            // can happen before the ICE connection actually finishes
            // checking - showing "Connected" at this point is what made
            // one side look connected while the other was still stuck
            // negotiating/failing. The real "Connected" state is set
            // from oniceconnectionstatechange below instead, since that
            // reflects whether a media path was actually established.

        };


    conn.oniceconnectionstatechange =
        () => {

            const state =
                conn.iceConnectionState;

            if (state === "checking") {

                // don't stomp on a "Connected"/timer state that's
                // already showing - ICE can briefly re-enter
                // "checking" on its own during normal negotiation
                // even while audio keeps flowing fine
                clearReconnectGraceTimer();

                if (callStatusText && !callTimerInterval) {
                    callStatusText.textContent =
                        "Connecting...";
                }

            } else if (
                state === "connected" ||
                state === "completed"
            ) {

                // recovered (or connected for the first time) - drop
                // any pending "Reconnecting..." grace timer and any
                // in-flight restart bookkeeping
                clearReconnectGraceTimer();
                iceRestartInFlight = false;

                if (callStatusText) {
                    callStatusText.textContent =
                        "Connected";
                }

                startCallTimer();

            } else if (state === "disconnected") {

                // "disconnected" is often a brief blip (a dropped
                // packet, a network switch, or even just normal churn
                // right as the call is being set up) that recovers on
                // its own within a second or two. Jumping straight to
                // "Reconnecting..." here was flashing that message on
                // calls that were never actually broken - and calls
                // that were left with nothing that ever tried to fix
                // them. So: wait a couple of seconds, and only show
                // "Reconnecting..." (and try an ICE restart) if it's
                // still disconnected by then.
                clearReconnectGraceTimer();

                reconnectGraceTimer = setTimeout(() => {

                    reconnectGraceTimer = null;

                    if (conn.iceConnectionState !== "disconnected") {
                        return;
                    }

                    if (callStatusText) {
                        callStatusText.textContent =
                            "Reconnecting...";
                    }

                    attemptIceRestart(conn);

                }, 2000);

            } else if (state === "failed") {

                clearReconnectGraceTimer();

                // try to actually recover once before telling the
                // person the call is dead
                if (!iceRestartInFlight) {

                    if (callStatusText) {
                        callStatusText.textContent =
                            "Reconnecting...";
                    }

                    attemptIceRestart(conn);

                } else if (callStatusText) {

                    callStatusText.textContent =
                        "Connection failed — this can happen on some networks/firewalls. Try again, or on a different network.";

                }

            }

        };


    return conn;

}


// ============================================================
// CALL UI
// ============================================================

const callRemoteAvatar =
    document.getElementById("callRemoteAvatar");

const callRemoteAvatarCircle =
    document.getElementById("callRemoteAvatarCircle");

function showCallUI(
    callType,
    statusText,
    avatarHtml
) {

    if (callOverlay) {

        callOverlay.classList.remove(
            "hidden"
        );

        callOverlay.dataset.callActive = "true";

    }


    if (callStatusText) {

        callStatusText.textContent =
            statusText;

    }


    if (localVideo) {

        localVideo.srcObject =
            localStream;

        localVideo.style.display =
            callType === "video"
                ? "block"
                : "none";

    }


    if (remoteVideo) {

        remoteVideo.style.display =
            callType === "video"
                ? "block"
                : "none";

    }

    if (callRemoteAvatarCircle) {
        callRemoteAvatarCircle.innerHTML =
            avatarHtml || avatarMarkup(null, null);
    }

    if (callRemoteAvatar) {
        callRemoteAvatar.classList.toggle(
            "hidden",
            callType === "video"
        );
    }

    if (addParticipantBtn) {
        addParticipantBtn.hidden = false;
    }

    const toVideoBtn = document.getElementById("toVideoBtn");
    if (toVideoBtn) toVideoBtn.hidden = callType === "video";

    // a fresh call always starts full-screen, not minimized
    restoreCall();

    if (floatingCallBubbleLabel) {
        floatingCallBubbleLabel.textContent =
            callType === "video" ? "Video call" : "Voice call";
    }

    if (floatingCallBubbleIcon) {
        floatingCallBubbleIcon.innerHTML =
            avatarHtml || DEFAULT_INCOMING_CALL_ICON;
    }

}


// ============================================================
// CALL TIMER (drives both the in-call clock and the bubble clock)
// ============================================================

function formatCallDuration(totalSeconds) {

    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;

    const pad = (n) => String(n).padStart(2, "0");

    return mins >= 60
        ? `${pad(Math.floor(mins / 60))}:${pad(mins % 60)}:${pad(secs)}`
        : `${pad(mins)}:${pad(secs)}`;

}

function startCallTimer() {

    // already running (e.g. ICE re-connected) - don't reset the clock
    if (callTimerInterval) return;

    callTimerStartedAt = Date.now();

    const tick = () => {

        const elapsed =
            Math.floor((Date.now() - callTimerStartedAt) / 1000);

        const label =
            formatCallDuration(elapsed);

        if (callTimerText) {
            callTimerText.textContent = label;
            callTimerText.classList.remove("hidden");
        }

        if (floatingCallBubbleTimer) {
            floatingCallBubbleTimer.textContent = label;
            floatingCallBubbleTimer.classList.remove("hidden");
        }

    };

    tick();
    callTimerInterval = setInterval(tick, 1000);

}

function stopCallTimer() {

    if (callTimerInterval) {
        clearInterval(callTimerInterval);
        callTimerInterval = null;
    }

    callTimerStartedAt = null;

    if (callTimerText) {
        callTimerText.classList.add("hidden");
        callTimerText.textContent = "00:00";
    }

    if (floatingCallBubbleTimer) {
        floatingCallBubbleTimer.classList.add("hidden");
        floatingCallBubbleTimer.textContent = "00:00";
    }

}


// ============================================================
// MINIMIZE CALL (go back to the app, call keeps running as a
// small floating, draggable bubble) / RESTORE CALL
// ============================================================

function minimizeCall() {

    if (!callOverlay || isCallMinimized) return;

    isCallMinimized = true;

    // hide the full-screen call UI only - pc/localStream/remote
    // stream are untouched, so audio (and video, off-screen) keep
    // flowing exactly as before
    callOverlay.classList.add("hidden");

    if (floatingCallBubble) {
        floatingCallBubble.classList.remove("hidden");
    }

    updateActiveCallBannerVisibility();

}

function restoreCall() {

    isCallMinimized = false;

    if (floatingCallBubble) {
        floatingCallBubble.classList.add("hidden");
    }

    if (callOverlay && callOverlay.dataset.callActive === "true") {
        callOverlay.classList.remove("hidden");
    }

    updateActiveCallBannerVisibility();

}

// Shows a small "call in progress, tap to return" banner inside the
// currently-open chat once the person has scrolled up a good way
// from the bottom while their call is minimized - mirrors WhatsApp's
// ongoing-call bar, but only surfaces when they've scrolled away
// instead of sitting on screen the whole time.
function updateActiveCallBannerVisibility() {

    if (!activeCallBanner || !messagesEl) return;

    const belongsToOpenChat =
        isCallMinimized &&
        activeCallChatId &&
        activeChat &&
        activeCallChatId === activeChat.id;

    if (!belongsToOpenChat) {
        activeCallBanner.classList.add("hidden");
        return;
    }

    const distanceFromBottom =
        messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;

    // only surface once they've scrolled up a good way from the
    // latest messages - near the bottom, the floating call bubble
    // is already visible and this would just be redundant
    const scrolledUpFar = distanceFromBottom > 220;

    if (!scrolledUpFar) {
        activeCallBanner.classList.add("hidden");
        return;
    }

    if (activeCallBannerText) {
        activeCallBannerText.textContent =
            (currentCallType === "video" ? "Video call" : "Voice call") + " in progress";
    }

    activeCallBanner.classList.remove("hidden");

}

if (messagesEl) {
    messagesEl.addEventListener("scroll", updateActiveCallBannerVisibility);
}

if (activeCallBannerJoin) {
    activeCallBannerJoin.addEventListener("click", restoreCall);
}

if (minimizeCallBtn) {
    minimizeCallBtn.addEventListener("click", minimizeCall);
}

// tapping the bubble (as opposed to dragging it) returns to the
// full call screen
if (floatingCallBubble) {

    let dragging = false;
    let moved = false;
    let dragOffsetX = 0;
    let dragOffsetY = 0;

    floatingCallBubble.addEventListener("pointerdown", (e) => {

        dragging = true;
        moved = false;

        const rect = floatingCallBubble.getBoundingClientRect();

        dragOffsetX = e.clientX - rect.left;
        dragOffsetY = e.clientY - rect.top;

        floatingCallBubble.setPointerCapture(e.pointerId);

    });

    floatingCallBubble.addEventListener("pointermove", (e) => {

        if (!dragging) return;

        moved = true;

        const maxX = window.innerWidth - floatingCallBubble.offsetWidth - 8;
        const maxY = window.innerHeight - floatingCallBubble.offsetHeight - 8;

        const nextX = Math.min(Math.max(8, e.clientX - dragOffsetX), maxX);
        const nextY = Math.min(Math.max(8, e.clientY - dragOffsetY), maxY);

        floatingCallBubble.style.left = `${nextX}px`;
        floatingCallBubble.style.top = `${nextY}px`;
        floatingCallBubble.style.right = "auto";

    });

    const endDrag = (e) => {

        if (!dragging) return;

        dragging = false;

        // a genuine drag shouldn't also count as a "tap to restore"
        if (!moved) {
            restoreCall();
        }

    };

    floatingCallBubble.addEventListener("pointerup", endDrag);
    floatingCallBubble.addEventListener("pointercancel", endDrag);

}

if (floatingCallBubbleHangup) {

    floatingCallBubbleHangup.addEventListener("click", (e) => {

        // don't let this also trigger the bubble's own tap-to-restore
        e.stopPropagation();

        // "call-end" forces the call fully closed on the other end -
        // only fire it for a genuine 1:1 (nobody else on the call).
        // With extra participants, resetGroupCallState (inside
        // endCallCleanup below) tells each of them individually that
        // we've left, and their own side decides whether the call is
        // now over for them too - so it doesn't yank a still-ongoing
        // group call out from under everyone else just because one
        // person hung up.
        if (callPartnerId && myParticipants.size <= 2) {
            socket.emit("call-end", { toId: callPartnerId });
        }

        endCallCleanup();

    });

}


// ============================================================
// END CALL CLEANUP
// ============================================================

function endCallCleanup() {

    // safety net — guarantees the ringtone stops however the call
    // screen closes (accept/decline/hangup/rejected/ended)
    stopRingtoneLoop();

    // if the other side ends/cancels the call while we're still on
    // the ringing screen (either the classic 1:1 "Incoming Call" or
    // a group-call ring we haven't answered yet), that screen has to
    // close too - otherwise it's stuck showing a call that no longer
    // exists on the other end
    if (incomingCall && !incomingCall.classList.contains("hidden")) {
        incomingCall.classList.add("hidden");
    }
    if (incomingTitle) incomingTitle.textContent = "Incoming Call";
    pendingOffer = null;
    pendingGroupInvite = null;
    activeCallChatId = null;

    // tear down any extra (beyond the original 1:1 partner) call
    // participants - see MULTI-PARTY (GROUP) CALLING
    resetGroupCallState();

    stopCallTimer();

    clearReconnectGraceTimer();
    iceRestartInFlight = false;

    isCallMinimized = false;

    if (floatingCallBubble) {
        floatingCallBubble.classList.add("hidden");
    }

    if (activeCallBanner) {
        activeCallBanner.classList.add("hidden");
    }

    if (callOverlay) {

        callOverlay.classList.add(
            "hidden"
        );

        callOverlay.dataset.callActive = "false";

    }


    if (pc) {

        pc.close();

        pc =
            null;

    }


    if (localStream) {

        localStream
            .getTracks()
            .forEach(
                track =>
                    track.stop()
            );


        localStream =
            null;

    }


    if (remoteVideo) {

        remoteVideo.srcObject =
            null;

    }

    if (callRemoteAvatarCircle) {
        callRemoteAvatarCircle.innerHTML = "";
    }

    if (floatingCallBubbleIcon) {
        floatingCallBubbleIcon.innerHTML = DEFAULT_INCOMING_CALL_ICON;
    }

    speakerOn = false;

    if (localVideo) {

        localVideo.srcObject =
            null;

    }


    callPartnerId =
        null;

    pendingIceCandidates =
        [];

    currentCallType =
        null;

    cameraTrack =
        null;

    if (screenShareStream) {

        screenShareStream
            .getTracks()
            .forEach(track => track.stop());

        screenShareStream =
            null;

    }

    stopCallRecording(true);

    resetCallEffects();

    if (screenShareBtn) {
        screenShareBtn.classList.remove("active-control");
    }

}


// ============================================================
// HANG UP
// ============================================================

if (hangupBtn) {

    hangupBtn.addEventListener(
        "click",
        () => {

            // "call-end" forces the call fully closed on the other
            // end - only fire it for a genuine 1:1 (nobody else on
            // the call). With extra participants, resetGroupCallState
            // (inside endCallCleanup below) tells each of them
            // individually that we've left, and their own side
            // decides whether the call is now over for them too.
            if (
                callPartnerId &&
                myParticipants.size <= 2
            ) {

                socket.emit(
                    "call-end",
                    {
                        toId:
                            callPartnerId
                    }
                );

            }


            endCallCleanup();

        }
    );

}


// ============================================================
// MUTE
// ============================================================

if (muteBtn) {

    muteBtn.addEventListener(
        "click",
        () => {

            if (!localStream) {
                return;
            }


            const track =
                localStream
                    .getAudioTracks()[0];


            if (!track) {
                return;
            }


            track.enabled =
                !track.enabled;


            muteBtn.classList.toggle(
                "recording",
                !track.enabled
            );
            const micIcon = muteBtn.querySelector("i");
            if (micIcon) micIcon.className = track.enabled ? "fa-solid fa-microphone" : "fa-solid fa-microphone-slash";
            sendCallSignal("muted", !track.enabled);

        }
    );

}


// ============================================================
// SPEAKER
// ============================================================
// Toggles whether we can hear the other side - applied to the 1:1
// remote stream and every group-call tile's audio at once, so it
// works the same regardless of how many people are on the call.

const QUIET_VOLUME = 0.45; // lower playback gives the mic less to pick up

function applyCallVolume() {
    const volume = speakerOn ? 1 : QUIET_VOLUME;
    document.querySelectorAll("#remoteVideo, .call-tile video").forEach(v => {
        v.muted = false;
        v.volume = volume;
    });
    if (speakerBtn) speakerBtn.classList.toggle("active-control", speakerOn);
}

if (speakerBtn) {
    speakerBtn.addEventListener("click", () => {
        speakerOn = !speakerOn;
        applyCallVolume();
    });
}


// ============================================================
// SHARE SCREEN
// ============================================================
// Swaps the outgoing video track for a screen-capture track using
// replaceTrack, so it doesn't need a fresh offer/answer round trip.
// Only available once a video call is live (an audio-only call has
// no video m-line in its SDP to swap a track into).

async function toggleScreenShare() {

    if (!navigator.mediaDevices?.getDisplayMedia) {
        showNiceAlert("Mobile browsers (Chrome and Safari on phones) don't allow websites to share the phone screen, so this works from a computer. Sharing from a phone needs a native app wrapper around this site.", { title: "Screen share", icon: "fa-desktop" });
        return;
    }

    if (!pc || currentCallType !== "video") {

        showNiceAlert("Screen sharing is only available during a video call.", { title: "Screen share", icon: "fa-desktop" });
        return;

    }


    const sender =
        pc.getSenders().find(s => s.track && s.track.kind === "video");

    if (!sender) return;


    // already sharing — switch back to the camera
    if (screenShareStream) {

        screenShareStream
            .getTracks()
            .forEach(track => track.stop());

        screenShareStream =
            null;


        if (cameraTrack) {

            await sender.replaceTrack(cameraTrack);

            if (localVideo) localVideo.srcObject = localStream;

        }


        if (screenShareBtn) screenShareBtn.classList.remove("active-control");

        return;

    }


    try {

        screenShareStream =
            await navigator.mediaDevices.getDisplayMedia({
                video: true,
                audio: false
            });

    }

    catch (err) {

        // user cancelled the picker, or the browser doesn't support it
        return;

    }


    const screenTrack =
        screenShareStream.getVideoTracks()[0];

    if (!screenTrack) return;


    await sender.replaceTrack(screenTrack);

    if (localVideo) localVideo.srcObject = screenShareStream;

    if (screenShareBtn) screenShareBtn.classList.add("active-control");


    // if the person stops sharing from the browser's own "Stop
    // sharing" control (instead of our button), switch back to the
    // camera automatically instead of leaving a dead video track
    screenTrack.addEventListener("ended", () => {

        if (screenShareStream) toggleScreenShare();

    });

}

if (screenShareBtn) {

    screenShareBtn.addEventListener(
        "click",
        toggleScreenShare
    );

}


// ============================================================
// RECORD CALL
// (mixes local + remote audio via the Web Audio API, and - for
// video calls - composites both video feeds onto a canvas, then
// records the result with MediaRecorder and downloads it as a file
// once the recording is stopped)
// ============================================================

let callRecorder = null;
let callRecordedChunks = [];
let recordingAudioCtx = null;
let recordingCanvas = null;
let recordingCanvasRAF = null;

function buildRecordingStream() {

    recordingAudioCtx = new (window.AudioContext || window.webkitAudioContext)();

    const destination =
        recordingAudioCtx.createMediaStreamDestination();

    // local mic audio
    if (localStream && localStream.getAudioTracks().length) {

        recordingAudioCtx
            .createMediaStreamSource(new MediaStream(localStream.getAudioTracks()))
            .connect(destination);

    }

    // remote party's audio
    if (remoteVideo && remoteVideo.srcObject) {

        const remoteAudioTracks =
            remoteVideo.srcObject.getAudioTracks();

        if (remoteAudioTracks.length) {

            recordingAudioCtx
                .createMediaStreamSource(new MediaStream(remoteAudioTracks))
                .connect(destination);

        }

    }


    // audio-only call: the mixed audio track is the whole recording
    if (currentCallType !== "video") {
        return destination.stream;
    }


    // video call: composite both video feeds onto a canvas so a
    // single file captures what both people saw and heard
    recordingCanvas = document.createElement("canvas");
    recordingCanvas.width = 1280;
    recordingCanvas.height = 720;

    const ctx = recordingCanvas.getContext("2d");

    const drawFrame = () => {

        ctx.fillStyle = "#05070c";
        ctx.fillRect(0, 0, recordingCanvas.width, recordingCanvas.height);

        if (remoteVideo && remoteVideo.videoWidth) {
            ctx.drawImage(remoteVideo, 0, 0, recordingCanvas.width, recordingCanvas.height);
        }

        if (localVideo && localVideo.videoWidth) {

            const pipW = recordingCanvas.width * 0.25;
            const pipH = pipW * (localVideo.videoHeight / localVideo.videoWidth || 0.75);

            ctx.drawImage(
                localVideo,
                recordingCanvas.width - pipW - 20,
                recordingCanvas.height - pipH - 20,
                pipW,
                pipH
            );

        }

        recordingCanvasRAF = requestAnimationFrame(drawFrame);

    };

    drawFrame();


    const canvasStream = recordingCanvas.captureStream(30);
    const mixed = new MediaStream();

    canvasStream.getVideoTracks().forEach(t => mixed.addTrack(t));
    destination.stream.getAudioTracks().forEach(t => mixed.addTrack(t));

    return mixed;

}

function startCallRecording() {

    if (!pc || !localStream || callRecorder) return;


    let stream;

    try {

        stream = buildRecordingStream();

    }

    catch (err) {

        showNiceAlert("Couldn't start recording on this browser.", { title: "Voice message", icon: "fa-microphone" });
        return;

    }


    callRecordedChunks = [];

    try {

        callRecorder = new MediaRecorder(stream, {
            mimeType:
                MediaRecorder.isTypeSupported("video/webm;codecs=vp9,opus")
                    ? "video/webm;codecs=vp9,opus"
                    : "video/webm"
        });

    }

    catch (err) {

        callRecorder = new MediaRecorder(stream);

    }


    callRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size) callRecordedChunks.push(e.data);
    };

    callRecorder.onstop = () => {

        if (callRecordedChunks.length) {

            const blob = new Blob(callRecordedChunks, { type: "video/webm" });
            const url = URL.createObjectURL(blob);

            const a = document.createElement("a");
            a.href = url;
            a.download = `call-recording-${Date.now()}.webm`;
            document.body.appendChild(a);
            a.click();
            a.remove();

            setTimeout(() => URL.revokeObjectURL(url), 10000);

        }


        if (recordingCanvasRAF) {
            cancelAnimationFrame(recordingCanvasRAF);
            recordingCanvasRAF = null;
        }

        if (recordingAudioCtx) {
            recordingAudioCtx.close().catch(() => {});
            recordingAudioCtx = null;
        }

        recordingCanvas = null;
        callRecordedChunks = [];

    };

    callRecorder.start(1000);

    if (recordCallBtn) recordCallBtn.classList.add("rec-active");
    if (callRecordingBadge) callRecordingBadge.classList.remove("hidden");

}

function stopCallRecording(silent) {

    if (!callRecorder) return;

    if (callRecorder.state !== "inactive") {
        callRecorder.stop();
    }

    callRecorder = null;

    if (recordCallBtn) recordCallBtn.classList.remove("rec-active");
    if (callRecordingBadge) callRecordingBadge.classList.add("hidden");

}

if (recordCallBtn) {

    recordCallBtn.addEventListener(
        "click",
        () => {

            if (callRecorder) {
                stopCallRecording();
            } else {
                startCallRecording();
            }

        }
    );

}


// ============================================================
// INCOMING CALL
// ============================================================

const incomingTitle =
    document.getElementById("incomingTitle");

// Shared by every kind of incoming ring (1:1 call, a fresh group
// call, or being added to an in-progress call) so they all get the
// same full-screen ring treatment + looping ringtone instead of
// some using a plain confirm popup.
const incomingCallAvatar =
    document.getElementById("incomingCallAvatar");

const DEFAULT_INCOMING_CALL_ICON =
    '<i class="fa-solid fa-phone"></i>';

function showIncomingCallScreen(titleText, bodyText, avatarHtml) {

    if (incomingTitle) incomingTitle.textContent = titleText;
    if (incomingText) incomingText.textContent = bodyText;

    if (incomingCallAvatar) {
        incomingCallAvatar.innerHTML = avatarHtml || DEFAULT_INCOMING_CALL_ICON;
    }

    if (incomingCall) {
        incomingCall.classList.remove("hidden");
    }

    startRingtoneLoop(true);
}

function hideIncomingCallScreen() {

    stopRingtoneLoop();

    if (incomingCall) {
        incomingCall.classList.add("hidden");
    }

    if (incomingTitle) incomingTitle.textContent = "Incoming Call";

    if (incomingCallAvatar) {
        incomingCallAvatar.innerHTML = DEFAULT_INCOMING_CALL_ICON;
    }
}

socket.on(
    "incoming-call",
    ({
        fromId,
        fromName,
        offer,
        callType
    }) => {

        pendingOffer = {

            fromId,
            fromName,
            offer,
            callType

        };

        showIncomingCallScreen(
            "Incoming Call",
            `${fromName} is ${
                callType === "video"
                    ? "video calling"
                    : "calling"
            } you`,
            avatarMarkup(fromName, getUserAvatar(fromId))
        );

    }
);


// ============================================================
// ACCEPT CALL
// ============================================================

if (acceptCallBtn) {

    acceptCallBtn.addEventListener(
        "click",
        async () => {

            if (pendingGroupInvite) {
                await acceptGroupInvite();
                return;
            }

            if (!pendingOffer) {
                return;
            }


            hideIncomingCallScreen();


            const {
                fromId,
                fromName,
                offer,
                callType
            } =
                pendingOffer;


            callPartnerId =
                fromId;


            if (!mediaDevicesAvailable()) {

                showNiceAlert(mediaErrorMessage(null), { title: "Camera & mic", icon: "fa-video" });

                socket.emit(
                    "call-reject",
                    {
                        toId:
                            fromId
                    }
                );

                pendingOffer =
                    null;

                return;

            }


            try {

                localStream =
                    await getCallAudioStream(
                        callType
                    );
        notifyCallMediaLimited();

            }

            catch (err) {

                showNiceAlert(mediaErrorMessage(err), { title: "Camera & mic", icon: "fa-video" });


                socket.emit(
                    "call-reject",
                    {
                        toId:
                            fromId
                    }
                );


                pendingOffer =
                    null;


                return;

            }


            currentCallType =
                callType;

            cameraTrack =
                callType === "video"
                    ? localStream.getVideoTracks()[0] || null
                    : null;


            showCallUI(
                callType,
                "Connecting...",
                avatarMarkup(fromName, getUserAvatar(fromId))
            );


            pc =
                createPeerConnection();


            localStream
                .getTracks()
                .forEach(
                    track =>
                        pc.addTrack(
                            track,
                            localStream
                        )
                );


            await pc.setRemoteDescription(
                new RTCSessionDescription(
                    offer
                )
            );

            // Now that pc exists and has the caller's SDP applied,
            // add back in any of the caller's ICE candidates that
            // arrived while we were still ringing (see
            // pendingIceCandidates above) - otherwise they're lost
            // for good and the connection can fail even though both
            // sides are actually reachable.
            await flushPendingIceCandidates();


            const answer =
                await pc.createAnswer();


            await pc.setLocalDescription(
                boostAudioQuality(answer)
            );


            socket.emit(
                "call-answer",
                {
                    toId:
                        fromId,
                    answer:
                        pc.localDescription
                }
            );

            // we just answered - both sides' audio tracks are
            // attached already, so treat the call as live and start
            // the clock right now instead of waiting on ICE (which
            // used to be the only thing that started the timer, and
            // could lag or briefly flicker through "Reconnecting..."
            // right as the call was picked up)
            if (callStatusText) {
                callStatusText.textContent = "Connected";
            }

            startCallTimer();

            // seed the multi-party call state so "Add participant"
            // works on an otherwise ordinary 1:1 call too
            activeCallId = genCallId("c");
            activeCallChatId = fromId;
            myParticipants = new Map([
                [me.id, { name: me.name }],
                [fromId, { name: fromName || "Caller" }]
            ]);


            pendingOffer =
                null;

        }
    );

}


// ============================================================
// DECLINE CALL
// ============================================================

if (declineCallBtn) {

    declineCallBtn.addEventListener(
        "click",
        () => {

            if (pendingGroupInvite) {

                socket.emit("call-add-decline", {
                    toId: pendingGroupInvite.fromId,
                    callId: pendingGroupInvite.callId
                });

                pendingGroupInvite = null;
                hideIncomingCallScreen();
                return;
            }

            if (!pendingOffer) {
                return;
            }


            socket.emit(
                "call-reject",
                {
                    toId:
                        pendingOffer.fromId
                }
            );


            hideIncomingCallScreen();


            pendingOffer =
                null;

        }
    );

}


// ============================================================
// CALL ANSWER
// ============================================================

socket.on(
    "call-answer",
    async ({
        answer
    }) => {

        if (!pc) {
            return;
        }

        // they picked up - the ringback stops the moment an answer
        // comes back, same as a real phone call
        stopRingtoneLoop();

        try {

            await pc.setRemoteDescription(
                new RTCSessionDescription(
                    answer
                )
            );

            await flushPendingIceCandidates();

            // The other side just answered - both ends already have
            // their audio tracks attached and are sending, so treat
            // the call as live right now rather than waiting on ICE
            // (which can lag a beat, or briefly dip through
            // "checking"/"disconnected" while it finishes negotiating
            // and used to show a false "Reconnecting..." right at the
            // moment the call was actually picked up). ICE reaching
            // "connected" below is still the source of truth for a
            // *real* reconnect later in the call - this just makes
            // sure the very first "someone answered" moment always
            // feels instant.
            if (callStatusText) {
                callStatusText.textContent = "Connected";
            }

            startCallTimer();

        }

        catch (err) {

            console.error(
                "Call answer error:",
                err
            );

        }

    }
);


// ============================================================
// ICE RESTART RENEGOTIATION (recovering a stuck call)
// ============================================================

socket.on(
    "call-renegotiate-offer",
    async ({ fromId, offer } = {}) => {

        if (!pc || !offer || fromId !== callPartnerId) return;

        try {

            await pc.setRemoteDescription(
                new RTCSessionDescription(offer)
            );

            const switchingToVideo = offer.toVideo && currentCallType !== "video";
            if (switchingToVideo) showVideoLayout();

            await flushPendingIceCandidates();

            const answer =
                await pc.createAnswer();

            await pc.setLocalDescription(
                boostAudioQuality(answer)
            );

            socket.emit(
                "call-renegotiate-answer",
                {
                    toId: fromId,
                    answer: pc.localDescription
                }
            );

            if (switchingToVideo) {
                showNiceAlert("This is now a video call. Tap the camera button to turn your camera on.", { title: "Video call", icon: "fa-video" });
            }

        } catch (err) {

            console.error("ICE restart (offer) error:", err);
            iceRestartInFlight = false;

        }

    }
);

socket.on(
    "call-renegotiate-answer",
    async ({ fromId, answer } = {}) => {

        if (!pc || !answer || fromId !== callPartnerId) return;

        try {

            await pc.setRemoteDescription(
                new RTCSessionDescription(answer)
            );

            await flushPendingIceCandidates();

        } catch (err) {

            console.error("ICE restart (answer) error:", err);
            iceRestartInFlight = false;

        }

    }
);


// ============================================================
// ICE CANDIDATE
// ============================================================

socket.on(
    "ice-candidate",
    async ({
        candidate
    }) => {

        if (!candidate) {

            return;

        }


        if (
            !pc ||
            !pc.remoteDescription ||
            !pc.remoteDescription.type
        ) {

            // No peer connection yet (callee hasn't hit Accept), or
            // we haven't applied the remote SDP yet - hold onto this
            // candidate instead of dropping it, and add it once we
            // catch up.
            pendingIceCandidates.push(
                candidate
            );

            return;

        }


        try {

            await pc.addIceCandidate(
                new RTCIceCandidate(
                    candidate
                )
            );

        }

        catch (err) {

            console.error(
                "ICE error:",
                err
            );

        }

    }
);


// ============================================================
// CALL REJECTED
// ============================================================

socket.on(
    "call-rejected",
    () => {

        // they declined - stop the ringback right away rather than
        // waiting for the cleanup safety net a moment later
        stopRingtoneLoop();

        if (callStatusText) {

            callStatusText.textContent =
                "Call declined";

        }


        setTimeout(
            endCallCleanup,
            1200
        );

    }
);


// ============================================================
// CALL ENDED
// ============================================================

socket.on(
    "call-ended",
    () => {

        markMissedCallIfRinging();

        endCallCleanup();

    }
);


// ============================================================
// CLOSE MENUS WHEN CLICKING OUTSIDE
// ============================================================

document.addEventListener(
    "click",
    (e) => {

        if (
            accountMenu &&
            accountBtn &&
            !accountMenu.contains(e.target) &&
            !accountBtn.contains(e.target)
        ) {

            accountMenu.classList.add(
                "hidden"
            );

        }

    }
);


// ============================================================
// HELPERS
// ============================================================

function escapeHtml(
    str
) {

    const div =
        document.createElement(
            "div"
        );


    div.textContent =
        String(str);


    return div.innerHTML;

}


// escapeHtml above doesn't escape quote characters (fine for text
// nodes, not safe inside an attribute like src="..."), so avatar
// URLs — which can come from other users over the network — get
// their own stricter escaper before going into an <img src="">.
function escapeAttr(
    str
) {

    return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");

}


// looks up a person's profile picture wherever we might have it cached -
// the live presence list first (freshest), then the saved friend profile
// (so it still works for someone who's currently offline)
function getUserAvatar(id) {

    if (!id) return null;

    return (
        (usersOnline[id] && usersOnline[id].avatar) ||
        (friendProfiles[id] && friendProfiles[id].avatar) ||
        null
    );
}

function getGroupAvatar(groupId) {

    if (!groupId) return null;

    const group = myGroups.get(groupId);

    return (group && group.icon) || null;
}

function avatarMarkup(
    name,
    avatarUrl
) {

    if (avatarUrl) {

        return `<img class="avatar-img" src="${escapeAttr(avatarUrl)}" alt="">`;

    }


    const initial =
        (name || "?")
            .charAt(0)
            .toUpperCase();


    return escapeHtml(
        initial
    );

}


function formatTime(
    ts
) {

    const d =
        new Date(ts);


    return d.toLocaleTimeString(
        [],
        {
            hour:
                "2-digit",

            minute:
                "2-digit"
        }
    );

}

// WhatsApp-style "last seen today/yesterday/DD/MM/YYYY at H:MM" line
function formatLastSeen(ts) {

    if (!ts) return null;

    const d = new Date(ts);
    const now = new Date();

    const isSameDay = (a, b) =>
        a.getFullYear() === b.getFullYear() &&
        a.getMonth() === b.getMonth() &&
        a.getDate() === b.getDate();

    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);

    const time = formatTime(ts);

    if (isSameDay(d, now)) return `last seen today at ${time}`;
    if (isSameDay(d, yesterday)) return `last seen yesterday at ${time}`;

    return `last seen ${d.toLocaleDateString()} at ${time}`;
}

socket.on("last-seen", ({ userId, lastSeen }) => {

    if (!activeChat || activeChat.isGroup || activeChat.id !== userId) return;
    if (usersOnline[userId]) return; // came back online in the meantime

    const text = formatLastSeen(lastSeen);
    if (chatStatus && text) chatStatus.textContent = text;
});


// ============================================================
// SAFETY: FIND FRIEND STARTS COMPLETELY CLOSED
// ============================================================

function forceCloseFindFriend() {

    if (!findFriendPanel) return;


    findFriendPanel.classList.add(
        "hidden"
    );


    findFriendPanel.style.display =
        "none";

    findFriendPanel.style.visibility =
        "hidden";

    findFriendPanel.style.opacity =
        "0";

    findFriendPanel.style.pointerEvents =
        "none";

}


// Close immediately
forceCloseFindFriend();


// Close again after everything loads
window.addEventListener(
    "load",
    () => {

        forceCloseFindFriend();

    }
);

// ============================================================
// ============================================================
//  NEW FEATURE WIRING (Status, Channels, Communities, Calls tab,
//  chat lock / secret code / wallpaper, polls, share contact,
//  archived chats, in-chat search, message context menu,
//  attach menu, export/clear chat)
//
//  These sections wire up markup that was added to nodi.html.
//  Anything that needs the server (statuses, channels,
//  communities, polls, shared contacts) emits a socket event
//  and listens for a matching one - the server-side handlers
//  for those are the next pass. Everything else (locks, mute,
//  wallpaper, archive, search, export) works fully client-side.
// ============================================================
// ============================================================

function $id(id) { return document.getElementById(id); }

function openModal(el) { if (el) el.classList.remove("hidden"); }
function closeModal(el) { if (el) el.classList.add("hidden"); }

// clicking the dimmed backdrop of any .modal-overlay closes it
document.addEventListener("click", (e) => {
    if (e.target && e.target.classList && e.target.classList.contains("modal-overlay")) {
        e.target.classList.add("hidden");
    }
});


// ============================================================
// SIDEBAR NAV TABS (Chats / Status / Calls)
// ============================================================

(function wireSidebarNavTabs() {

    const tabs = document.querySelectorAll("#sidebarNavTabs .sidebar-nav-tab");
    const views = {
        chats: $id("chatsView"),
        status: $id("statusView"),
        calls: $id("callsView")
    };

    if (!tabs.length) return;

    tabs.forEach(tab => {
        tab.addEventListener("click", () => {

            const view = tab.dataset.sidebarView;
            if (!view || !views[view]) return;

            tabs.forEach(t => t.classList.toggle("active", t === tab));

            Object.keys(views).forEach(key => {
                if (views[key]) views[key].classList.toggle("hidden", key !== view);
            });

            if (view === "status") {
                const dot = $id("statusUnreadDot");
                if (dot) dot.classList.add("hidden");
                requestStatuses();
            }

            if (view === "calls") {
                renderCallHistory();
            }

        });
    });

})();


// ============================================================
// ARCHIVED CHATS
// ============================================================

function getArchivedChats() {
    try {
        return JSON.parse(localStorage.getItem("siteChatArchived") || "[]");
    } catch (e) {
        return [];
    }
}

function saveArchivedChats(list) {
    localStorage.setItem("siteChatArchived", JSON.stringify(list));
}

function isChatArchived(id) {
    return getArchivedChats().includes(id);
}

function setChatArchived(id, archived) {
    const list = getArchivedChats();
    const idx = list.indexOf(id);
    if (archived && idx === -1) list.push(id);
    if (!archived && idx !== -1) list.splice(idx, 1);
    saveArchivedChats(list);
    renderArchivedChatsList();
}

function renderArchivedChatsList() {

    const toggle = $id("archivedChatsToggle");
    const listEl = $id("archivedChatsList");
    const countEl = $id("archivedCount");

    const archived = getArchivedChats();

    if (toggle) toggle.classList.toggle("hidden", archived.length === 0);
    if (countEl) countEl.textContent = String(archived.length);

    if (!listEl) return;

    if (!archived.length) {
        listEl.innerHTML = "";
        return;
    }

    listEl.innerHTML = archived.map(id => {

        const group = myGroups.get(id);
        const profile = friendProfiles[id];
        const name = group ? group.name : (profile ? profile.name : (usersOnline[id] ? usersOnline[id].name : "Chat"));

        return `
            <div class="friend-item archived-chat-item" data-id="${id}">
                <span class="find-text"><strong>${escapeHtml(name || "Chat")}</strong></span>
                <button class="unarchive-btn" data-id="${id}" title="Unarchive"><i class="fa-solid fa-box-open"></i></button>
            </div>
        `;

    }).join("");

    listEl.querySelectorAll(".archived-chat-item").forEach(item => {
        item.addEventListener("click", (e) => {
            if (e.target.closest(".unarchive-btn")) return;
            const id = item.dataset.id;
            const group = myGroups.get(id);
            openChat(id, group ? group.name : ((friendProfiles[id] && friendProfiles[id].name) || (usersOnline[id] && usersOnline[id].name) || "Chat"), group);
        });
    });

    listEl.querySelectorAll(".unarchive-btn").forEach(btn => {
        btn.addEventListener("click", (e) => {
            e.stopPropagation();
            setChatArchived(btn.dataset.id, false);
        });
    });

}

if ($id("archivedChatsToggle")) {
    $id("archivedChatsToggle").addEventListener("click", () => {
        const listEl = $id("archivedChatsList");
        if (listEl) listEl.classList.toggle("hidden");
    });
}

renderArchivedChatsList();


// ============================================================
// CHAT LOCK (PIN-protected chats) + SECRET CODE
// ============================================================

function getLockedChats() {
    try {
        return JSON.parse(localStorage.getItem("siteChatLockedChats") || "[]");
    } catch (e) {
        return [];
    }
}

function saveLockedChats(list) {
    localStorage.setItem("siteChatLockedChats", JSON.stringify(list));
}

function isChatLocked(id) {
    return getLockedChats().includes(id);
}

function getChatLockPin() {
    return localStorage.getItem("siteChatLockPin") || "";
}

function getSecretCode() {
    return localStorage.getItem("siteChatSecretCode") || "";
}

let chatLockModalMode = "set"; // "set" | "unlock-folder"

// true once the user has switched biometric unlock off and back on
// inside the open modal, so the next PIN submit enrolls a brand new
// fingerprint / Face ID credential instead of keeping the saved one
let chatLockBiometricReenroll = false;
let chatLockBiometricWasUnchecked = false;

// ------------------------------------------------------------
// Biometric app lock (WebAuthn platform authenticator)
//
// This is purely local: there's no server involved. Enrolling a
// credential here just lets this device's fingerprint / Face ID
// prompt stand in for typing the PIN on THIS device — it's a
// shortcut for the PIN, not a replacement for having one, and it
// carries the same "client-side lock" security level as the PIN
// already does.
// ------------------------------------------------------------

function webAuthnAvailable() {
    return Boolean(window.PublicKeyCredential && navigator.credentials);
}

function getBiometricCredentialId() {
    return localStorage.getItem("siteChatBiometricCredId") || "";
}

function saveBiometricCredentialId(id) {
    localStorage.setItem("siteChatBiometricCredId", id);
}

function clearBiometricCredential() {
    localStorage.removeItem("siteChatBiometricCredId");
}

function hasBiometricUnlock() {
    return Boolean(getBiometricCredentialId());
}

function bufToBase64(buf) {
    return btoa(String.fromCharCode(...new Uint8Array(buf)));
}

function base64ToBuf(b64) {
    return Uint8Array.from(atob(b64), c => c.charCodeAt(0)).buffer;
}

async function enrollBiometricUnlock() {

    if (!webAuthnAvailable()) return false;

    try {

        const credential = await navigator.credentials.create({
            publicKey: {
                challenge: crypto.getRandomValues(new Uint8Array(32)),
                rp: { name: "Site Chat" },
                user: {
                    id: crypto.getRandomValues(new Uint8Array(16)),
                    name: "site-chat-lock",
                    displayName: "Site Chat App Lock"
                },
                pubKeyCredParams: [
                    { type: "public-key", alg: -7 },   // ES256
                    { type: "public-key", alg: -257 }  // RS256
                ],
                authenticatorSelection: {
                    authenticatorAttachment: "platform",
                    userVerification: "required"
                },
                timeout: 60000
            }
        });

        if (!credential) return false;

        saveBiometricCredentialId(bufToBase64(credential.rawId));
        return true;

    } catch (err) {
        return false;
    }

}

async function unlockWithBiometric() {

    const credId = getBiometricCredentialId();
    if (!webAuthnAvailable() || !credId) return false;

    try {

        const assertion = await navigator.credentials.get({
            publicKey: {
                challenge: crypto.getRandomValues(new Uint8Array(32)),
                allowCredentials: [{
                    type: "public-key",
                    id: base64ToBuf(credId),
                    transports: ["internal"]
                }],
                userVerification: "required",
                timeout: 60000
            }
        });

        return Boolean(assertion);

    } catch (err) {
        return false;
    }

}

function openChatLockModal(mode) {

    chatLockModalMode = mode;

    const modal = $id("chatLockModal");
    const title = $id("chatLockModalTitle");
    const text = $id("chatLockModalText");
    const pinInput = $id("chatLockPinInput");
    const err = $id("chatLockError");
    const bioBtn = $id("chatLockBiometricBtn");
    const bioEnableRow = $id("chatLockBiometricEnableRow");
    const bioEnableToggle = $id("chatLockBiometricEnableToggle");
    const bioEnableLabel = bioEnableRow ? bioEnableRow.querySelector("span") : null;

    if (!modal) return;

    if (pinInput) pinInput.value = "";
    if (err) {
        err.textContent = "Incorrect PIN, try again.";
        err.classList.add("hidden");
    }

    chatLockBiometricReenroll = false;
    chatLockBiometricWasUnchecked = false;

    const hasPin = !!getChatLockPin();
    const bioEnrolled = hasBiometricUnlock();

    if (mode === "set") {
        if (title) title.textContent = activeChat && isChatLocked(activeChat.id) ? "Unlock this chat" : "Lock this chat";
        if (text) text.textContent = hasPin
            ? "Enter your PIN to continue."
            : "Create a PIN. Locked chats move to a separate folder that only opens with this PIN.";
    } else {
        if (title) title.textContent = "Locked Chats";
        if (text) text.textContent = "Enter your PIN or secret code to view locked chats.";
    }

    // Quick-unlock button: only once a PIN exists and a biometric
    // credential has already been enrolled on this device.
    if (bioBtn) {
        bioBtn.classList.toggle("hidden", !(hasPin && webAuthnAvailable() && bioEnrolled));
    }

    // Enable/disable row: lets the user opt in (or out) of biometric
    // unlock the next time they correctly enter their PIN. Hidden
    // entirely if this device/browser has no platform authenticator.
    if (bioEnableRow) {
        bioEnableRow.classList.toggle("hidden", !webAuthnAvailable());
    }
    if (bioEnableToggle) bioEnableToggle.checked = bioEnrolled;
    if (bioEnableLabel) {
        bioEnableLabel.textContent = bioEnrolled
            ? "Unlock with fingerprint / Face ID is on for this device (uncheck to turn off)"
            : "Also allow unlocking with this device's fingerprint / Face ID";
    }

    openModal(modal);
    if (pinInput) pinInput.focus();

}

async function submitChatLockPin() {

    const pinInput = $id("chatLockPinInput");
    const err = $id("chatLockError");
    const bioEnableToggle = $id("chatLockBiometricEnableToggle");
    const pin = pinInput ? pinInput.value.trim() : "";

    if (!pin) return;

    const storedPin = getChatLockPin();
    const wantsBiometric = Boolean(bioEnableToggle && bioEnableToggle.checked);

    const syncBiometricEnrollment = async () => {
        if (wantsBiometric && (!hasBiometricUnlock() || chatLockBiometricReenroll)) {
            // turning it on: always take a fresh fingerprint / Face ID
            // check and save a new credential, never reuse the old one
            const previousId = getBiometricCredentialId();
            clearBiometricCredential();
            const enrolled = await enrollBiometricUnlock();
            if (!enrolled) {
                // nothing new was saved; don't leave a stale saved one behind
                showNiceAlert("Couldn't set up fingerprint / Face ID unlock on this device.", { title: "Biometric unlock", icon: "fa-fingerprint" });
            }
            chatLockBiometricReenroll = false;
        } else if (!wantsBiometric && hasBiometricUnlock()) {
            clearBiometricCredential();
        }
    };

    if (!storedPin) {
        // first time - this PIN becomes the lock PIN
        localStorage.setItem("siteChatLockPin", pin);
        await syncBiometricEnrollment();
        finishChatLockAction();
        return;
    }

    if (pin === storedPin || (chatLockModalMode === "unlock-folder" && pin === getSecretCode() && getSecretCode())) {
        await syncBiometricEnrollment();
        finishChatLockAction();
        return;
    }

    if (err) {
        err.textContent = "Incorrect PIN, try again.";
        err.classList.remove("hidden");
    }

}

function finishChatLockAction() {

    closeModal($id("chatLockModal"));

    if (chatLockModalMode === "set" && activeChat) {

        const locked = getLockedChats();
        const idx = locked.indexOf(activeChat.id);

        if (idx === -1) {
            locked.push(activeChat.id);
        } else {
            locked.splice(idx, 1);
        }

        saveLockedChats(locked);
        renderLockedChatsFolder();

    } else if (chatLockModalMode === "unlock-folder") {

        renderLockedChatsFolder(true);

    }

}

function renderLockedChatsFolder(revealed) {

    const toggle = $id("lockedChatsToggle");
    const locked = getLockedChats();

    if (toggle) toggle.classList.toggle("hidden", locked.length === 0);

    if (!toggle) return;

    toggle.onclick = () => {

        if (!revealed) {
            openChatLockModal("unlock-folder");
            return;
        }

        const names = locked.map(id => {
            const group = myGroups.get(id);
            return (group && group.name) || (friendProfiles[id] && friendProfiles[id].name) || (usersOnline[id] && usersOnline[id].name) || "Chat";
        });

        showNiceAlert(names.length ? `Locked chats: ${names.join(", ")}` : "No locked chats yet.", { title: "Locked Chats", icon: "fa-lock" });

    };

}

if ($id("chatLockBiometricEnableToggle")) {
    $id("chatLockBiometricEnableToggle").addEventListener("change", (e) => {
        // off -> on while a credential is already saved means "turn it on
        // again", which must take a fresh fingerprint
        if (e.target.checked) {
            if (hasBiometricUnlock() && chatLockBiometricWasUnchecked) chatLockBiometricReenroll = true;
        } else {
            chatLockBiometricWasUnchecked = true;
        }
    });
}

if ($id("closeChatLockModal")) $id("closeChatLockModal").addEventListener("click", () => closeModal($id("chatLockModal")));
if ($id("chatLockSubmitBtn")) $id("chatLockSubmitBtn").addEventListener("click", submitChatLockPin);
if ($id("chatLockPinInput")) $id("chatLockPinInput").addEventListener("keydown", (e) => { if (e.key === "Enter") submitChatLockPin(); });

if ($id("chatLockBiometricBtn")) {
    $id("chatLockBiometricBtn").addEventListener("click", async () => {

        const ok = await unlockWithBiometric();

        if (ok) {
            finishChatLockAction();
            return;
        }

        const err = $id("chatLockError");
        if (err) {
            err.textContent = "Fingerprint / Face ID unlock failed or was cancelled. Enter your PIN instead.";
            err.classList.remove("hidden");
        }

    });
}

if ($id("chatLockOption")) {
    $id("chatLockOption").addEventListener("click", () => {
        closeModal($id("disappearingMenu"));
        if (!activeChat) return;
        openChatLockModal("set");
    });
}

// Secret code modal (lets the user set an alternate unlock code for
// the Locked Chats folder, opened from Privacy & security)
if ($id("closeSecretCodeModal")) $id("closeSecretCodeModal").addEventListener("click", () => closeModal($id("secretCodeModal")));

if ($id("saveSecretCodeBtn")) {
    $id("saveSecretCodeBtn").addEventListener("click", () => {

        const code = $id("secretCodeInput") ? $id("secretCodeInput").value.trim() : "";
        const confirm = $id("secretCodeConfirmInput") ? $id("secretCodeConfirmInput").value.trim() : "";

        if (!code || code.length < 4) {
            showNiceAlert("Secret code must be at least 4 characters.", { title: "Try again" });
            return;
        }

        if (code !== confirm) {
            showNiceAlert("Codes don't match.", { title: "Try again" });
            return;
        }

        localStorage.setItem("siteChatSecretCode", code);

        if ($id("secretCodeReplacePinToggle") && $id("secretCodeReplacePinToggle").checked) {
            localStorage.setItem("siteChatLockPin", code);
        }

        closeModal($id("secretCodeModal"));
        showNiceAlert("Secret code saved.", { title: "Done", icon: "fa-circle-check" });

    });
}

function openSecretCodeModal() {
    const modal = $id("secretCodeModal");
    if ($id("secretCodeInput")) $id("secretCodeInput").value = "";
    if ($id("secretCodeConfirmInput")) $id("secretCodeConfirmInput").value = "";
    openModal(modal);
}

renderLockedChatsFolder();


// ============================================================
// CHAT WALLPAPER
// ============================================================

function getChatWallpaper(id) {
    try {
        return JSON.parse(localStorage.getItem("siteChatWallpapers") || "{}")[id] || "default";
    } catch (e) {
        return "default";
    }
}

function setChatWallpaper(id, wallpaper) {
    let map = {};
    try { map = JSON.parse(localStorage.getItem("siteChatWallpapers") || "{}"); } catch (e) {}
    map[id] = wallpaper;
    localStorage.setItem("siteChatWallpapers", JSON.stringify(map));
    applyChatWallpaper();
}

function applyChatWallpaper() {

    const messagesEl = $id("messages");
    if (!messagesEl || !activeChat) return;

    messagesEl.className = messagesEl.className.replace(/\bwallpaper-\S+/g, "").trim();
    if (!messagesEl.classList.contains("messages")) messagesEl.classList.add("messages");

    const wp = getChatWallpaper(activeChat.id);

    if (isCustomWallpaperValue(wp)) {
        messagesEl.classList.add("wallpaper-custom");
        messagesEl.style.backgroundImage = `url("${wp}")`;
    } else {
        messagesEl.style.backgroundImage = "";
        if (wp && wp !== "default") messagesEl.classList.add(`wallpaper-${wp}`);
    }

}

// a custom uploaded wallpaper is stored as its /upload URL rather
// than one of the fixed preset names ("slate", "forest", etc.)
function isCustomWallpaperValue(wp) {
    return !!wp && /^(https?:|\/|data:image)/.test(wp);
}

if ($id("closeChatWallpaperModal")) $id("closeChatWallpaperModal").addEventListener("click", () => closeModal($id("chatWallpaperModal")));

if ($id("chatWallpaperOption")) {
    $id("chatWallpaperOption").addEventListener("click", () => {

        closeModal($id("disappearingMenu"));
        if (!activeChat) return;

        const grid = $id("wallpaperSwatchGrid");
        const current = getChatWallpaper(activeChat.id);

        if (grid) {
            grid.querySelectorAll(".wallpaper-swatch").forEach(sw => {
                sw.classList.toggle("selected", !isCustomWallpaperValue(current) && sw.dataset.wallpaper === current);
            });
        }

        openModal($id("chatWallpaperModal"));

    });
}

(function wireWallpaperGrid() {
    const grid = $id("wallpaperSwatchGrid");
    if (!grid) return;
    grid.addEventListener("click", (e) => {
        const swatch = e.target.closest(".wallpaper-swatch");
        if (!swatch || !activeChat) return;
        grid.querySelectorAll(".wallpaper-swatch").forEach(sw => sw.classList.remove("selected"));
        swatch.classList.add("selected");
        setChatWallpaper(activeChat.id, swatch.dataset.wallpaper);
    });
})();

if ($id("wallpaperUploadBtn") && $id("wallpaperUploadInput")) {
    $id("wallpaperUploadBtn").addEventListener("click", () => $id("wallpaperUploadInput").click());
}

if ($id("wallpaperUploadInput")) {
    $id("wallpaperUploadInput").addEventListener("change", async () => {

        const input = $id("wallpaperUploadInput");
        const file = input.files && input.files[0];
        if (!file || !activeChat) return;

        if (!file.type.startsWith("image/")) {
            showNiceAlert("Please choose an image file for your wallpaper.", { title: "Wallpaper", icon: "fa-image" });
            input.value = "";
            return;
        }

        const formData = new FormData();
        formData.append("file", file);

        try {
            const res = await fetch("/upload", { method: "POST", body: formData });
            const data = await res.json();

            if (!data || !data.url) {
                showNiceAlert("Couldn't upload that image. Please try a different file.", { title: "Upload failed", icon: "fa-image" });
                return;
            }

            setChatWallpaper(activeChat.id, data.url);

            const grid = $id("wallpaperSwatchGrid");
            if (grid) grid.querySelectorAll(".wallpaper-swatch").forEach(sw => sw.classList.remove("selected"));

        } catch (err) {
            showNiceAlert("Couldn't upload that image right now.", { title: "Upload failed", icon: "fa-image" });
        } finally {
            input.value = "";
        }
    });
}

if ($id("resetWallpaperBtn")) {
    $id("resetWallpaperBtn").addEventListener("click", () => {
        if (!activeChat) return;
        setChatWallpaper(activeChat.id, "default");
        const grid = $id("wallpaperSwatchGrid");
        if (grid) {
            grid.querySelectorAll(".wallpaper-swatch").forEach(sw => sw.classList.toggle("selected", sw.dataset.wallpaper === "default"));
        }
    });
}


// ============================================================
// CHAT MUTE
// ============================================================

function getMutedChats() {
    try {
        return JSON.parse(localStorage.getItem("siteChatMuted") || "[]");
    } catch (e) {
        return [];
    }
}

function isChatMuted(id) {
    return getMutedChats().includes(id);
}

function toggleChatMuted(id) {
    const list = getMutedChats();
    const idx = list.indexOf(id);
    if (idx === -1) list.push(id); else list.splice(idx, 1);
    localStorage.setItem("siteChatMuted", JSON.stringify(list));
    return idx === -1;
}

if ($id("muteChatOption")) {
    $id("muteChatOption").addEventListener("click", () => {
        closeModal($id("disappearingMenu"));
        if (!activeChat) return;
        const nowMuted = toggleChatMuted(activeChat.id);
        const label = $id("muteChatOption").querySelector("span");
        if (label) label.innerHTML = nowMuted
            ? '<i class="fa-solid fa-bell"></i> Unmute notifications'
            : '<i class="fa-solid fa-bell-slash"></i> Mute notifications';
    });
}


// ============================================================
// VIEW CONTACT / ADVANCED PRIVACY / BLOCK (chat more-options)
// ============================================================

if ($id("viewContactOption")) {
    $id("viewContactOption").addEventListener("click", () => {
        closeModal($id("disappearingMenu"));
        if (!activeChat) return;
        if (activeChat.isGroup) {
            if (typeof openGroupInfoModal === "function") openGroupInfoModal();
        } else {
            const id = activeChat.id;

            if (getPersonPhone(id)) {
                showContactCard(id);
            } else {
                // not known yet - ask the server, and show the card
                // as soon as "contact-info" comes back
                pendingViewContactId = id;
                socket.emit("get-contact-info", { ids: [id] });

                setTimeout(() => {
                    if (pendingViewContactId === id) {
                        pendingViewContactId = null;
                        showContactCard(id);
                    }
                }, 2500);
            }
        }
    });
}

let pendingViewContactId = null;

function showContactCard(id) {

    const name =
        (usersOnline[id] && usersOnline[id].name) ||
        (friendProfiles[id] && friendProfiles[id].name) ||
        (activeChat && activeChat.id === id ? activeChat.name : id);

    const phone = formatPhoneDisplay(getPersonPhone(id));
    const status = usersOnline[id] ? "Online" : "Offline";

    showNiceAlert(
        `${name}\n${phone ? `Phone: ${phone}` : "Phone number not available"}\n${status}`,
        { title: "Contact", icon: "fa-user" }
    );
}

if ($id("advancedPrivacyOption")) {
    $id("advancedPrivacyOption").addEventListener("click", () => {
        closeModal($id("disappearingMenu"));
        showNiceAlert("Advanced chat privacy settings for this chat.", { title: "Advanced privacy", icon: "fa-shield-halved" });
    });
}

if ($id("blockContactOption")) {
    $id("blockContactOption").addEventListener("click", () => {
        closeModal($id("disappearingMenu"));
        if (!activeChat || activeChat.isGroup) return;
        if (typeof handleFriendAction === "function") {
            handleFriendAction(activeChat.id, "block");
        } else {
            socket.emit("block-user", { userId: activeChat.id });
        }
    });
}


// ============================================================
// EXPORT CHAT / CLEAR CHAT / ARCHIVE CHAT
// ============================================================

if ($id("exportChatOption")) {
    $id("exportChatOption").addEventListener("click", () => {
        closeModal($id("disappearingMenu"));
        if (!activeChat) return;
        openModal($id("exportChatModal"));
    });
}
if ($id("closeExportChatModal")) $id("closeExportChatModal").addEventListener("click", () => closeModal($id("exportChatModal")));

if ($id("exportChatConfirmBtn")) {
    $id("exportChatConfirmBtn").addEventListener("click", () => {

        if (!activeChat) return;

        const msgs = conversations[activeChat.id] || [];
        const includeMedia = $id("exportIncludeMediaToggle") ? $id("exportIncludeMediaToggle").checked : true;

        const lines = msgs.map(m => {
            const who = (m.from && m.from.id) === (me && me.id) ? "You" : (m.from && m.from.name) || "Them";
            const when = m.time ? new Date(m.time).toLocaleString() : "";
            const body = m.text || (m.attachment ? (includeMedia ? `[attachment: ${m.attachment.name || m.attachment.kind || "file"}${m.attachment.url ? " - " + m.attachment.url : ""}]` : "[attachment omitted]") : "");
            return `[${when}] ${who}: ${body}`;
        });

        const blob = new Blob([lines.join("\n")], { type: "text/plain" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `chat-with-${(activeChat.name || "chat").replace(/\s+/g, "_")}.txt`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);

        closeModal($id("exportChatModal"));

    });
}

if ($id("archiveChatOption")) {
    $id("archiveChatOption").addEventListener("click", () => {
        closeModal($id("disappearingMenu"));
        if (!activeChat) return;
        setChatArchived(activeChat.id, !isChatArchived(activeChat.id));
    });
}

if ($id("closeClearChatModal")) $id("closeClearChatModal").addEventListener("click", () => closeModal($id("clearChatModal")));

if ($id("clearChatOption")) {
    $id("clearChatOption").addEventListener("click", () => {
        closeModal($id("disappearingMenu"));
        if (!activeChat) return;
        openModal($id("clearChatModal"));
    });
}

if ($id("clearChatConfirmBtn")) {
    $id("clearChatConfirmBtn").addEventListener("click", () => {

        if (!activeChat) return;

        const deleteStarred = $id("clearChatDeleteStarredToggle") ? $id("clearChatDeleteStarredToggle").checked : false;

        conversations[activeChat.id] = deleteStarred
            ? []
            : (conversations[activeChat.id] || []).filter(m => m.starred);

        if (typeof renderMessages === "function") renderMessages();

        socket.emit("clear-chat", { chatId: activeChat.id, deleteStarred });

        closeModal($id("clearChatModal"));

    });
}


// ============================================================
// SEARCH IN CHAT
// ============================================================

let chatSearchMatches = [];
let chatSearchIndex = -1;

function openChatSearchBar() {
    const bar = $id("chatSearchBar");
    if (!bar || !activeChat) return;
    bar.classList.remove("hidden");
    if ($id("chatSearchBarInput")) {
        $id("chatSearchBarInput").value = "";
        $id("chatSearchBarInput").focus();
    }
    chatSearchMatches = [];
    chatSearchIndex = -1;
    updateChatSearchCount();
}

function closeChatSearchBar() {
    closeModal(null);
    const bar = $id("chatSearchBar");
    if (bar) bar.classList.add("hidden");
    document.querySelectorAll(".msg-search-highlight").forEach(el => el.classList.remove("msg-search-highlight"));
}

function updateChatSearchCount() {
    const countEl = $id("chatSearchMatchCount");
    if (!countEl) return;
    countEl.textContent = chatSearchMatches.length
        ? `${chatSearchIndex + 1}/${chatSearchMatches.length}`
        : "0/0";
}

function runChatSearch(query) {

    document.querySelectorAll(".msg-search-highlight").forEach(el => el.classList.remove("msg-search-highlight"));

    chatSearchMatches = [];
    chatSearchIndex = -1;

    if (!query || !query.trim()) {
        updateChatSearchCount();
        return;
    }

    const q = query.trim().toLowerCase();
    const bubbles = document.querySelectorAll("#messages .message, #messages .msg-bubble, #messages [data-msg-id]");

    bubbles.forEach(el => {
        if (el.textContent && el.textContent.toLowerCase().includes(q)) {
            chatSearchMatches.push(el);
        }
    });

    updateChatSearchCount();

    if (chatSearchMatches.length) jumpToChatSearchMatch(0);

}

function jumpToChatSearchMatch(index) {

    if (!chatSearchMatches.length) return;

    chatSearchIndex = (index + chatSearchMatches.length) % chatSearchMatches.length;

    document.querySelectorAll(".msg-search-highlight").forEach(el => el.classList.remove("msg-search-highlight"));

    const el = chatSearchMatches[chatSearchIndex];
    if (el) {
        el.classList.add("msg-search-highlight");
        el.scrollIntoView({ behavior: "smooth", block: "center" });
    }

    updateChatSearchCount();

}

if ($id("searchInChatBtn")) $id("searchInChatBtn").addEventListener("click", openChatSearchBar);
if ($id("chatSearchCloseBtn")) $id("chatSearchCloseBtn").addEventListener("click", closeChatSearchBar);
if ($id("chatSearchBarInput")) $id("chatSearchBarInput").addEventListener("input", (e) => runChatSearch(e.target.value));
if ($id("chatSearchNextBtn")) $id("chatSearchNextBtn").addEventListener("click", () => jumpToChatSearchMatch(chatSearchIndex + 1));
if ($id("chatSearchPrevBtn")) $id("chatSearchPrevBtn").addEventListener("click", () => jumpToChatSearchMatch(chatSearchIndex - 1));


// ============================================================
// MESSAGE CONTEXT MENU (right-click / long-press on a message)
// ============================================================

(function wireMsgContextMenu() {

    const menu = $id("msgContextMenu");
    if (!menu) return;

    function itemsFor(msgEl, msg) {

        const mine = !!(msg && me && msg.from.id === me.id);
        const isPinned = !!(msg && activeChat && pinnedMessages[activeChat.id] === msg.id);

        const items = [
            { icon: "fa-reply", label: "Reply", action: "reply" }
        ];

        if (msg && canEditMessage(msg)) {
            items.push({ icon: "fa-pen", label: "Edit", action: "edit" });
        }

        items.push({ icon: "fa-share", label: "Forward", action: "forward" });
        items.push({ icon: "fa-star", label: msg && msg.starred ? "Unstar" : "Star", action: "star" });
        items.push({ icon: "fa-thumbtack", label: isPinned ? "Unpin" : "Pin", action: "pin" });

        if (msg && msg.text) {
            items.push({ icon: "fa-copy", label: "Copy", action: "copy" });
        }

        items.push({ icon: "fa-trash", label: "Delete for me", action: "delete", danger: true });

        if (mine && msg && !msg.deletedForEveryone) {
            items.push({ icon: "fa-trash", label: "Delete for everyone", action: "delete-everyone", danger: true });
        }

        return items.map(it =>
            `<button class="msg-context-menu-item${it.danger ? " danger" : ""}" data-action="${it.action}">
                <i class="fa-solid ${it.icon}"></i> ${it.label}
            </button>`
        ).join("");

    }

    function findMsgId(el) {
        const target = el.closest("[data-msg-id]") || el.closest(".message") || el.closest(".msg-bubble");
        return target ? (target.dataset.msgId || target.id) : null;
    }

    function showMenuAt(x, y, msgEl) {
        const msgId = findMsgId(msgEl);
        const msg = msgId && activeChat ? findMessageInConversation(activeChat.id, msgId) : null;
        menu.innerHTML = itemsFor(msgEl, msg);
        menu.dataset.forMsg = msgId || "";

        // Position first (off-hidden state is fine to measure), then
        // clamp so the menu never renders partly off-screen — with a
        // long item list (reply/edit/forward/star/pin/copy/delete) a
        // click near the bottom or right edge of the window would
        // otherwise push part of the menu past the viewport.
        menu.classList.remove("hidden");
        menu.style.left = `${x}px`;
        menu.style.top = `${y}px`;

        const margin = 8;
        const rect = menu.getBoundingClientRect();

        let left = x;
        let top = y;

        if (left + rect.width > window.innerWidth - margin) {
            left = Math.max(margin, window.innerWidth - rect.width - margin);
        }

        if (top + rect.height > window.innerHeight - margin) {
            // flip so the menu grows upward from the click point instead
            top = Math.max(margin, y - rect.height);
        }

        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
    }

    const messagesEl = $id("messages");
    if (messagesEl) {

        messagesEl.addEventListener("contextmenu", (e) => {
            const bubble = e.target.closest(".message, .msg-bubble, [data-msg-id]");
            if (!bubble) return;
            e.preventDefault();
            showMenuAt(e.clientX, e.clientY, bubble);
        });

        let pressTimer = null;
        messagesEl.addEventListener("touchstart", (e) => {
            const bubble = e.target.closest(".message, .msg-bubble, [data-msg-id]");
            if (!bubble) return;
            const touch = e.touches[0];
            pressTimer = setTimeout(() => showMenuAt(touch.clientX, touch.clientY, bubble), 500);
        });
        messagesEl.addEventListener("touchend", () => clearTimeout(pressTimer));
        messagesEl.addEventListener("touchmove", () => clearTimeout(pressTimer));

    }

    menu.addEventListener("click", (e) => {

        const btn = e.target.closest(".msg-context-menu-item");
        if (!btn) return;

        const msgId = menu.dataset.forMsg;
        const action = btn.dataset.action;
        const msg = msgId && activeChat ? findMessageInConversation(activeChat.id, msgId) : null;

        menu.classList.add("hidden");

        if (!msg) return;

        const row = document.querySelector(`[data-message-id="${msgId}"]`);

        if (action === "reply") startReply(msg);
        else if (action === "edit" && canEditMessage(msg)) startEditMessage(msg);
        else if (action === "forward") openForwardPicker(msg);
        else if (action === "star") toggleStarMessage(msg);
        else if (action === "pin") setPinnedMessage(msg, activeChat && pinnedMessages[activeChat.id] !== msg.id);
        else if (action === "copy" && msg.text && navigator.clipboard) navigator.clipboard.writeText(msg.text).catch(() => {});
        else if (action === "delete") deleteMessageForMe(msg, row);
        else if (action === "delete-everyone") deleteMessageForEveryone(msg);

    });

    document.addEventListener("click", (e) => {
        if (!menu.contains(e.target)) menu.classList.add("hidden");
    });

})();


// ============================================================
// ATTACH MENU (Document / Photos & Videos / Camera / Contact /
// Poll / Location)
// ============================================================

(function wireAttachMenu() {

    const menu = $id("attachMenu");
    const btn = attachBtn;

    if (!menu || !btn) return;

    btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (!activeChat) return;
        const opening = menu.classList.contains("hidden");
        if (opening) closeEmojiPanel(); // only one composer popup at a time
        menu.classList.toggle("hidden", !opening);
        btn.setAttribute("aria-expanded", String(opening));
    });

    document.addEventListener("click", (e) => {
        if (!menu.contains(e.target) && e.target !== btn) {
            menu.classList.add("hidden");
            btn.setAttribute("aria-expanded", "false");
        }
    });

    function pickFile(accept, forcedKind, capture) {
        if (!fileInput) return;
        fileInput.accept = accept;
        pendingForcedKind = forcedKind || null;
        if (capture) fileInput.setAttribute("capture", capture); else fileInput.removeAttribute("capture");
        fileInput.click();
        menu.classList.add("hidden");
    }

    if ($id("attachDocumentOption")) $id("attachDocumentOption").addEventListener("click", () => pickFile("*/*", "document"));
    if ($id("attachGalleryOption")) $id("attachGalleryOption").addEventListener("click", () => pickFile("image/*,video/*", null));
    if ($id("attachCameraOption")) $id("attachCameraOption").addEventListener("click", () => pickFile("image/*", "image", "environment"));

    if ($id("attachContactOption")) {
        $id("attachContactOption").addEventListener("click", () => {
            menu.classList.add("hidden");
            openShareContactModal();
        });
    }

    if ($id("attachPollOption")) {
        $id("attachPollOption").addEventListener("click", () => {
            menu.classList.add("hidden");
            openCreatePollModal();
        });
    }

    if ($id("attachLocationOption")) {
        $id("attachLocationOption").addEventListener("click", () => {
            menu.classList.add("hidden");
            if (!activeChat) return;
            openShareLocationModal();
        });
    }

})();


// ============================================================
// SHARE LOCATION (WhatsApp-style: preview your position, then send)
// ============================================================

let pendingLocation = null;
let locationRequestToken = 0;

function openShareLocationModal() {

    const modal = $id("shareLocationModal");
    if (!modal) return;

    pendingLocation = null;
    locationRequestToken++;

    const status = $id("shareLocationStatus");
    const preview = $id("shareLocationPreview");
    const sendBtn = $id("sendLocationBtn");

    if (preview) preview.innerHTML = "";
    if (sendBtn) sendBtn.disabled = true;

    const liveBox = $id("liveShareBox");
    if (liveBox) liveBox.style.display = activeChat && activeChat.isGroup ? "none" : "";

    openModal(modal);

    if (!navigator.geolocation) {
        if (status) status.textContent = "Location isn't available on this device or browser.";
        return;
    }

    if (!window.isSecureContext) {
        if (status) status.textContent = "Location only works on a secure (https) connection.";
        return;
    }

    if (status) status.textContent = "Finding your location…";

    const myToken = locationRequestToken;

    navigator.geolocation.getCurrentPosition(
        (pos) => {

            if (myToken !== locationRequestToken) return;

            pendingLocation = {
                lat: pos.coords.latitude,
                lng: pos.coords.longitude,
                accuracy: pos.coords.accuracy
            };

            if (preview) {
                preview.innerHTML = "";
                preview.appendChild(buildStaticMap(pendingLocation.lat, pendingLocation.lng, 300, 180));
            }

            if (status) {
                status.textContent =
                    `Send your current location · accurate to about ${Math.round(pendingLocation.accuracy)} m`;
            }

            if (sendBtn) sendBtn.disabled = false;
        },
        (err) => {

            if (myToken !== locationRequestToken) return;

            if (!status) return;

            status.textContent =
                err && err.code === 1
                    ? "Location permission is blocked. Allow location for this site in your browser settings, then try again."
                    : err && err.code === 3
                        ? "Finding your location took too long. Move to an open area and try again."
                        : "Couldn't get your location. Check that GPS/location is switched on.";
        },
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }
    );
}

if ($id("closeShareLocationModal")) {
    $id("closeShareLocationModal").addEventListener("click", () => {
        locationRequestToken++;
        closeModal($id("shareLocationModal"));
    });
}

if ($id("sendLocationBtn")) {
    $id("sendLocationBtn").addEventListener("click", () => {

        if (!activeChat || !pendingLocation) return;

        socket.emit("chat-message", {
            toId: activeChat.id,
            attachment: {
                kind: "location",
                lat: pendingLocation.lat,
                lng: pendingLocation.lng,
                accuracy: pendingLocation.accuracy
            }
        });

        pendingLocation = null;
        closeModal($id("shareLocationModal"));
    });
}


// ============================================================
// SHARE CONTACT
// (a friend from the app, a contact from the phone's own contact
// list via the Contact Picker, or a number typed in by hand)
// ============================================================

let selectedShareContactId = null;

function sendContactAttachment(name, phone, contactId) {

    if (!activeChat) return;

    const attachment = {
        kind: "contact",
        name: String(name || "Contact").slice(0, 80),
        phone: String(phone || "").slice(0, 30)
    };

    if (contactId) attachment.contactId = contactId;

    socket.emit("chat-message", { toId: activeChat.id, attachment });
}

function openShareContactModal() {

    const modal = $id("shareContactModal");
    if (!modal) return;

    selectedShareContactId = null;

    renderShareContactList("");
    if ($id("shareContactSearchInput")) $id("shareContactSearchInput").value = "";
    if ($id("shareContactManualName")) $id("shareContactManualName").value = "";
    if ($id("shareContactManualPhone")) $id("shareContactManualPhone").value = "";

    // numbers for friends who are offline are fetched from the server
    const missing = Object.keys(friendProfiles).filter(id => !getPersonPhone(id));
    if (missing.length) socket.emit("get-contact-info", { ids: missing });

    // the phone's contact list is only offered where the browser has it
    const phoneBtn = $id("shareFromPhoneBtn");
    if (phoneBtn) {
        const supported = "contacts" in navigator && "ContactsManager" in window;
        phoneBtn.classList.toggle("hidden", !supported);
    }

    openModal(modal);
}

function renderShareContactList(query) {

    const listEl = $id("shareContactList");
    if (!listEl) return;

    const q = (query || "").toLowerCase();

    const friends = Object.keys(friendProfiles)
        .map(id => ({ id, name: friendProfiles[id].name || "Friend", phone: getPersonPhone(id) }))
        .filter(f => f.name.toLowerCase().includes(q));

    listEl.innerHTML = friends.length
        ? friends.map(f => `
            <label class="modal-picker-item">
                <input type="radio" name="shareContactPick" data-id="${escapeAttr(f.id)}"${f.id === selectedShareContactId ? " checked" : ""}>
                <span>${escapeHtml(f.name)}${f.phone ? `<small class="picker-sub"> ${escapeHtml(formatPhoneDisplay(f.phone) || f.phone)}</small>` : ""}</span>
            </label>
        `).join("")
        : '<div class="add-participant-empty">No friends to share yet.</div>';

    listEl.querySelectorAll("input[type=radio]").forEach(radio => {
        radio.addEventListener("change", () => { selectedShareContactId = radio.dataset.id; });
    });
}

if ($id("shareContactSearchInput")) {
    $id("shareContactSearchInput").addEventListener("input", (e) => renderShareContactList(e.target.value));
}

if ($id("closeShareContactModal")) $id("closeShareContactModal").addEventListener("click", () => closeModal($id("shareContactModal")));

if ($id("sendContactBtn")) {
    $id("sendContactBtn").addEventListener("click", () => {

        if (!activeChat || !selectedShareContactId) {
            showNiceAlert("Pick a contact to share first.", { title: "No contact selected" });
            return;
        }

        const profile = friendProfiles[selectedShareContactId];

        sendContactAttachment(
            (profile && profile.name) || "Contact",
            getPersonPhone(selectedShareContactId),
            selectedShareContactId
        );

        closeModal($id("shareContactModal"));
    });
}

if ($id("shareFromPhoneBtn")) {
    $id("shareFromPhoneBtn").addEventListener("click", async () => {

        if (!activeChat) return;

        try {

            const picked = await navigator.contacts.select(["name", "tel"], { multiple: true });

            if (!picked || !picked.length) return;

            picked.slice(0, 10).forEach((c) => {
                const name = (c.name && c.name[0]) || "Contact";
                const phone = (c.tel && c.tel[0]) || "";
                sendContactAttachment(name, phone, null);
            });

            closeModal($id("shareContactModal"));

        } catch (err) {

            if (err && err.name === "AbortError") return; // closed the picker

            showNiceAlert("Couldn't open your phone's contacts.", { title: "Contacts unavailable" });
        }
    });
}

if ($id("sendManualContactBtn")) {
    $id("sendManualContactBtn").addEventListener("click", () => {

        const name = ($id("shareContactManualName").value || "").trim();
        const phone = ($id("shareContactManualPhone").value || "").trim();
        const digits = phone.replace(/\D/g, "");

        if (!name || digits.length < 7 || digits.length > 15 || !/^[\d+\s().-]+$/.test(phone)) {
            showNiceAlert("Enter a name and a valid phone number.", { title: "Check the details" });
            return;
        }

        sendContactAttachment(name, phone, null);
        closeModal($id("shareContactModal"));
    });
}


// ============================================================
// POLLS
// ============================================================

function openCreatePollModal() {

    const modal = $id("createPollModal");
    if (!modal) return;

    if ($id("pollQuestionInput")) $id("pollQuestionInput").value = "";
    if ($id("pollMultiAnswerToggle")) $id("pollMultiAnswerToggle").checked = false;

    const list = $id("pollOptionsList");
    if (list) {
        list.innerHTML = `
            <div class="poll-option-row"><input class="modal-text-input poll-option-input" type="text" maxlength="80" placeholder="Option 1"></div>
            <div class="poll-option-row"><input class="modal-text-input poll-option-input" type="text" maxlength="80" placeholder="Option 2"></div>
        `;
    }

    openModal(modal);

}

if ($id("closeCreatePollModal")) $id("closeCreatePollModal").addEventListener("click", () => closeModal($id("createPollModal")));

if ($id("addPollOptionBtn")) {
    $id("addPollOptionBtn").addEventListener("click", () => {
        const list = $id("pollOptionsList");
        if (!list) return;
        const count = list.querySelectorAll(".poll-option-row").length + 1;
        if (count > 12) return;
        const row = document.createElement("div");
        row.className = "poll-option-row";
        row.innerHTML = `<input class="modal-text-input poll-option-input" type="text" maxlength="80" placeholder="Option ${count}">`;
        list.appendChild(row);
    });
}

if ($id("createPollBtn")) {
    $id("createPollBtn").addEventListener("click", () => {

        if (!activeChat) return;

        const question = $id("pollQuestionInput") ? $id("pollQuestionInput").value.trim() : "";
        const options = Array.from(document.querySelectorAll("#pollOptionsList .poll-option-input"))
            .map(inp => inp.value.trim())
            .filter(Boolean);

        if (!question || options.length < 2) {
            showNiceAlert("Add a question and at least two options.", { title: "Poll incomplete" });
            return;
        }

        socket.emit("chat-message", {
            toId: activeChat.id,
            attachment: {
                kind: "poll",
                question,
                options,
                allowMultiple: $id("pollMultiAnswerToggle") ? $id("pollMultiAnswerToggle").checked : false
            }
        });

        closeModal($id("createPollModal"));

    });
}


// ============================================================
// STATUS / STORIES
// ============================================================

let myStatusColor = "green";
let statusMediaFile = null;

function requestStatuses() {
    socket.emit("get-statuses");
}

// keeps the status list accurate as updates hit their 24h expiry
// without needing to reopen the app
setInterval(requestStatuses, 60000);

function statusPreviewLine(update) {
    if (!update) return "";
    if (update.kind === "media") {
        const isVideo = update.url && /\.(mp4|webm|mov)$/i.test(update.url);
        const label = isVideo ? "Video" : "Photo";
        return update.caption ? `${label} · ${update.caption}` : label;
    }
    return update.text || "";
}

function renderStatusList(statuses) {

    const listEl = $id("statusList");
    const emptyEl = $id("noStatusUpdates");
    if (!listEl) return;

    if (!statuses || !statuses.length) {
        if (emptyEl) emptyEl.classList.remove("hidden");
        listEl.querySelectorAll(".status-item").forEach(el => el.remove());
        return;
    }

    if (emptyEl) emptyEl.classList.add("hidden");

    listEl.querySelectorAll(".status-item").forEach(el => el.remove());

    statuses.forEach((group, idx) => {
        const item = document.createElement("button");

        const updates = group.updates || [];
        const latest = updates[updates.length - 1];
        const isMine = me && group.id === me.id;
        const allSeen = isMine || updates.every(u => (u.viewers || []).some(v => v.id === (me && me.id)));

        item.className = `find-friend-btn status-item status-ring-${allSeen ? "seen" : "unseen"}`;

        const mediaThumb = latest && latest.kind === "media" && latest.url
            ? `<img class="status-item-thumb" src="${escapeAttr(latest.url)}" alt="">`
            : avatarMarkup(group.name, group.avatar);

        item.innerHTML = `
            <span class="find-icon status-item-ring"><span class="avatar-inner">${mediaThumb}</span></span>
            <span class="find-text">
                <strong>${escapeHtml(group.name || "Someone")}</strong>
                <small>${escapeHtml(statusPreviewLine(latest)) || `${updates.length} update(s)`}</small>
            </span>
        `;
        item.addEventListener("click", () => openStatusViewer(statuses, idx));
        listEl.appendChild(item);
    });

}

socket.on("statuses", (statuses) => {
    renderStatusList(statuses);
    refreshOpenStatusViewer(statuses);
});

socket.on("status-posted", () => requestStatuses());

// If the full-screen viewer is open when a "statuses" refresh comes in
// (e.g. someone else viewed/liked what we're looking at, or our own
// like/view just got acknowledged), swap in the fresh data and update
// the like/view counters live, without restarting the slide/timer.
function refreshOpenStatusViewer(statuses) {

    const overlay = $id("statusViewerOverlay");
    if (!overlay || overlay.classList.contains("hidden")) return;

    const group = currentStatusGroup();
    const update = currentStatusUpdate();
    if (!group || !update) return;

    const freshGroup = (statuses || []).find(g => g.id === group.id);
    const freshUpdate = freshGroup && freshGroup.updates.find(u => u.id === update.id);
    if (!freshGroup || !freshUpdate) return;

    statusViewerGroups = statuses;
    statusViewerGroupIdx = statuses.indexOf(freshGroup);

    const viewCountWrap = $id("statusViewCountWrap");
    const isMine = me && freshGroup.id === me.id;
    if (viewCountWrap) viewCountWrap.classList.toggle("hidden", !isMine);
    if (isMine && $id("statusViewCount")) $id("statusViewCount").textContent = String((freshUpdate.viewers || []).length);

    const likeBtn = $id("statusViewerLikeBtn");
    if (likeBtn) {
        const iLiked = !isMine && me && (freshUpdate.likes || []).some(l => l.id === me.id);
        const icon = likeBtn.querySelector("i");
        likeBtn.classList.toggle("liked", !!iLiked);
        if (icon) {
            icon.classList.toggle("fa-regular", !iLiked);
            icon.classList.toggle("fa-solid", !!iLiked);
        }
    }
}

if ($id("addStatusBtn")) $id("addStatusBtn").addEventListener("click", openCreateStatusModal);

function openCreateStatusModal() {

    const modal = $id("createStatusModal");
    if (!modal) return;

    if ($id("statusTextInput")) $id("statusTextInput").value = "";
    if ($id("statusCaptionInput")) $id("statusCaptionInput").value = "";
    statusMediaFile = null;

    const preview = $id("statusMediaPreview");
    if (preview) { preview.innerHTML = ""; preview.classList.add("hidden"); }

    openModal(modal);

}

if ($id("closeCreateStatusModal")) $id("closeCreateStatusModal").addEventListener("click", () => closeModal($id("createStatusModal")));

(function wireStatusComposeTabs() {

    const tabs = document.querySelectorAll(".status-compose-tab");
    tabs.forEach(tab => {
        tab.addEventListener("click", () => {
            tabs.forEach(t => t.classList.toggle("active", t === tab));
            const which = tab.dataset.statusTab;
            if ($id("statusTextTabContent")) $id("statusTextTabContent").classList.toggle("hidden", which !== "text");
            if ($id("statusMediaTabContent")) $id("statusMediaTabContent").classList.toggle("hidden", which !== "media");
        });
    });

})();

(function wireStatusColorSwatches() {

    const grid = $id("statusColorSwatchGrid");
    if (!grid) return;

    grid.addEventListener("click", (e) => {
        const sw = e.target.closest(".status-color-swatch");
        if (!sw) return;
        grid.querySelectorAll(".status-color-swatch").forEach(s => s.classList.remove("selected"));
        sw.classList.add("selected");
        myStatusColor = sw.dataset.statusColor;
    });

})();

if ($id("statusMediaPickBtn") && $id("statusMediaInput")) {
    $id("statusMediaPickBtn").addEventListener("click", () => $id("statusMediaInput").click());
}

if ($id("statusMediaInput")) {
    $id("statusMediaInput").addEventListener("change", () => {

        const file = $id("statusMediaInput").files[0];
        if (!file) return;

        statusMediaFile = file;

        const preview = $id("statusMediaPreview");
        if (preview) {
            preview.classList.remove("hidden");
            if (file.type.startsWith("image/")) {
                preview.innerHTML = `<img src="${URL.createObjectURL(file)}" alt="">`;
            } else {
                preview.innerHTML = `<i class="fa-solid fa-video"></i> ${escapeHtml(file.name)}`;
            }
        }

    });
}

// uploads a file with real progress events (fetch doesn't expose
// upload progress, which is exactly why a big video felt "stuck" -
// the button gave zero feedback while it silently transferred)
function uploadFileWithProgress(file, onProgress) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        const formData = new FormData();
        formData.append("file", file);

        xhr.upload.addEventListener("progress", (e) => {
            if (e.lengthComputable && onProgress) {
                onProgress(Math.round((e.loaded / e.total) * 100));
            }
        });

        xhr.addEventListener("load", () => {
            if (xhr.status >= 200 && xhr.status < 300) {
                try {
                    resolve(JSON.parse(xhr.responseText));
                } catch (e) {
                    reject(e);
                }
            } else {
                reject(new Error(`Upload failed (${xhr.status})`));
            }
        });

        xhr.addEventListener("error", () => reject(new Error("Upload failed")));

        xhr.open("POST", "/upload");
        xhr.send(formData);
    });
}

if ($id("postStatusBtn")) {
    $id("postStatusBtn").addEventListener("click", async () => {

        const btn = $id("postStatusBtn");
        if (btn.disabled) return; // already posting - ignore extra clicks

        const activeTab = document.querySelector(".status-compose-tab.active");
        const isMedia = activeTab && activeTab.dataset.statusTab === "media";
        const privacy = $id("statusPrivacySelect") ? $id("statusPrivacySelect").value : "contacts";

        if (isMedia) {

            if (!statusMediaFile) {
                showNiceAlert("Choose a photo or video first.", { title: "Nothing to post" });
                return;
            }

            const originalLabel = btn.textContent;
            btn.disabled = true;

            try {
                const data = await uploadFileWithProgress(statusMediaFile, (pct) => {
                    btn.textContent = `Uploading... ${pct}%`;
                });

                btn.textContent = "Posting...";

                socket.emit("post-status", {
                    kind: "media",
                    url: data.url,
                    caption: $id("statusCaptionInput") ? $id("statusCaptionInput").value.trim() : "",
                    privacy
                });
            } catch (err) {
                showNiceAlert("Couldn't upload that file right now.", { title: "Upload failed" });
                btn.disabled = false;
                btn.textContent = originalLabel;
                return;
            }

            btn.disabled = false;
            btn.textContent = originalLabel;

        } else {

            const text = $id("statusTextInput") ? $id("statusTextInput").value.trim() : "";

            if (!text) {
                showNiceAlert("Write something first.", { title: "Nothing to post" });
                return;
            }

            socket.emit("post-status", { kind: "text", text, color: myStatusColor, privacy });

        }

        closeModal($id("createStatusModal"));

    });
}


// ---- Status viewer (full-screen playback) ----

let statusViewerGroups = [];
let statusViewerGroupIdx = 0;
let statusViewerUpdateIdx = 0;
let statusViewerTimer = null;

function openStatusViewer(groups, groupIdx) {

    statusViewerGroups = groups;
    statusViewerGroupIdx = groupIdx;
    statusViewerUpdateIdx = 0;

    openModal($id("statusViewerOverlay"));
    playCurrentStatus();

}

function currentStatusGroup() { return statusViewerGroups[statusViewerGroupIdx]; }
function currentStatusUpdate() {
    const g = currentStatusGroup();
    return g && g.updates ? g.updates[statusViewerUpdateIdx] : null;
}

// Draws the top progress bars (one per update, like WhatsApp/Instagram
// stories) and animates a moving line across the current slide's bar,
// growing over `durationMs`. Also (re)schedules the auto-advance timer
// to fire when that line finishes, so both stay in sync.
function startStatusProgress(durationMs) {

    const group = currentStatusGroup();
    if (!group) return;

    const bars = $id("statusProgressBars");
    if (bars) {
        bars.innerHTML = group.updates.map((u, i) => {
            const state = i < statusViewerUpdateIdx ? "done" : (i === statusViewerUpdateIdx ? "active" : "");
            const isActive = i === statusViewerUpdateIdx;
            const isDone = i < statusViewerUpdateIdx;
            const style = isActive
                ? `width:0%; animation-duration:${durationMs}ms`
                : `width:${isDone ? "100%" : "0%"}`;
            return `<span class="status-progress-bar${state ? " " + state : ""}"><span class="status-progress-fill" style="${style}"></span></span>`;
        }).join("");
    }

    clearTimeout(statusViewerTimer);
    statusViewerTimer = setTimeout(nextStatus, durationMs);
}

function playCurrentStatus() {

    clearTimeout(statusViewerTimer);

    const group = currentStatusGroup();
    const update = currentStatusUpdate();

    if (!group || !update) {
        closeModal($id("statusViewerOverlay"));
        return;
    }

    if ($id("statusViewerName")) $id("statusViewerName").textContent = group.name || "";
    if ($id("statusViewerAvatar")) $id("statusViewerAvatar").innerHTML = avatarMarkup(group.name, group.avatar);
    if ($id("statusViewerTime")) $id("statusViewerTime").textContent = update.time ? new Date(update.time).toLocaleTimeString() : "Just now";

    const isVideo = update.kind === "media" && update.url && /\.(mp4|webm|mov)$/i.test(update.url);
    let durationMs = isVideo ? 15000 : 5000;

    const content = $id("statusViewerContent");
    if (content) {
        if (update.kind === "media") {
            content.innerHTML = isVideo
                ? `<video src="${update.url}" autoplay playsinline></video>`
                : `<img src="${update.url}" alt="">`;

            if (isVideo) {
                const videoEl = content.querySelector("video");
                if (videoEl) {

                    // videos play WITH sound by default, unless the
                    // viewer has already muted this session (mirrors
                    // the mute button's current icon state)
                    const muteBtn = $id("statusViewerMuteBtn");
                    const muteIcon = muteBtn && muteBtn.querySelector("i");
                    const wantsMuted = !!(muteIcon && muteIcon.classList.contains("fa-volume-xmark"));
                    videoEl.muted = wantsMuted;

                    videoEl.play().catch(() => {
                        // some browsers block autoplay-with-sound - fall
                        // back to muted playback instead of a frozen/silent video
                        videoEl.muted = true;
                        if (muteIcon) {
                            muteIcon.classList.remove("fa-volume-high");
                            muteIcon.classList.add("fa-volume-xmark");
                        }
                        videoEl.play().catch(() => {});
                    });

                    videoEl.addEventListener("loadedmetadata", () => {
                        if (!videoEl.duration || !isFinite(videoEl.duration)) return;
                        // sync the moving line + auto-advance timer to the
                        // clip's real length instead of the generic default
                        startStatusProgress(Math.min(Math.max(videoEl.duration * 1000, 3000), 60000));
                    }, { once: true });
                }
            }
        } else {
            content.innerHTML = `<div class="status-text-slide status-color-${update.color || "green"}">${escapeHtml(update.text || "")}</div>`;
        }
    }

    startStatusProgress(durationMs);

    const viewCountWrap = $id("statusViewCountWrap");
    const isMine = me && group.id === me.id;
    if (viewCountWrap) viewCountWrap.classList.toggle("hidden", !isMine);
    if (isMine && $id("statusViewCount")) $id("statusViewCount").textContent = String((update.viewers || []).length);

    const likeBtn = $id("statusViewerLikeBtn");
    if (likeBtn) {
        const iLiked = !isMine && me && (update.likes || []).some(l => l.id === me.id);
        const icon = likeBtn.querySelector("i");
        likeBtn.classList.toggle("liked", !!iLiked);
        if (icon) {
            icon.classList.toggle("fa-regular", !iLiked);
            icon.classList.toggle("fa-solid", !!iLiked);
        }
        // owners can see who liked their status, but can't like their own
        likeBtn.classList.toggle("hidden", !!isMine);
    }

    if (!isMine) socket.emit("view-status", { statusId: update.id, ownerId: group.id });

}

function nextStatus() {

    const group = currentStatusGroup();
    if (!group) return;

    if (statusViewerUpdateIdx < group.updates.length - 1) {
        statusViewerUpdateIdx++;
        playCurrentStatus();
    } else {
        // finished this person's last update - close back to the list
        // instead of rolling into the next contact's status, so each
        // person's story stays its own separate viewing session
        clearTimeout(statusViewerTimer);
        closeModal($id("statusViewerOverlay"));
    }

}

function prevStatus() {

    if (statusViewerUpdateIdx > 0) {
        statusViewerUpdateIdx--;
        playCurrentStatus();
    }
    // already at this person's first update - stay put rather than
    // jumping back into a different person's story

}

if ($id("statusViewerNextZone")) $id("statusViewerNextZone").addEventListener("click", nextStatus);
if ($id("statusViewerPrevZone")) $id("statusViewerPrevZone").addEventListener("click", prevStatus);

if ($id("statusViewerCloseBtn")) {
    $id("statusViewerCloseBtn").addEventListener("click", () => {
        clearTimeout(statusViewerTimer);
        closeModal($id("statusViewerOverlay"));
    });
}

if ($id("statusViewerMuteBtn")) {
    $id("statusViewerMuteBtn").addEventListener("click", () => {
        const icon = $id("statusViewerMuteBtn").querySelector("i");
        const muted = icon && icon.classList.contains("fa-volume-xmark");
        if (icon) {
            icon.classList.toggle("fa-volume-high", muted);
            icon.classList.toggle("fa-volume-xmark", !muted);
        }
        const media = document.querySelector("#statusViewerContent video");
        if (media) media.muted = !muted;
    });
}

if ($id("statusViewerMoreBtn")) {
    $id("statusViewerMoreBtn").addEventListener("click", async () => {
        const update = currentStatusUpdate();
        const group = currentStatusGroup();
        if (!update || !group) return;
        if (me && group.id === me.id) {
            const ok = await showNiceConfirm("Delete this status update?", {
                title: "Delete status",
                icon: "fa-trash",
                confirmText: "Delete"
            });
            if (ok) {
                socket.emit("delete-status", { statusId: update.id });
                closeModal($id("statusViewerOverlay"));
            }
        }
    });
}

if ($id("statusViewerLikeBtn")) {
    $id("statusViewerLikeBtn").addEventListener("click", () => {
        const update = currentStatusUpdate();
        const group = currentStatusGroup();
        if (!update || !group || !me || group.id === me.id) return;

        socket.emit("like-status", { statusId: update.id, ownerId: group.id });

        // optimistic local flip so it feels instant while we wait for
        // the server's "status-posted" refresh to come back
        const alreadyLiked = (update.likes || []).some(l => l.id === me.id);
        update.likes = update.likes || [];
        if (alreadyLiked) {
            update.likes = update.likes.filter(l => l.id !== me.id);
        } else {
            update.likes.push({ id: me.id, name: me.name, at: Date.now() });
        }

        const likeBtn = $id("statusViewerLikeBtn");
        const icon = likeBtn.querySelector("i");
        likeBtn.classList.toggle("liked", !alreadyLiked);
        if (icon) {
            icon.classList.toggle("fa-regular", alreadyLiked);
            icon.classList.toggle("fa-solid", !alreadyLiked);
        }
    });
}

// ============================================================
// STATUS VIEWERS SHEET — tap the view count on your own status
// to see who watched it and who liked it (opens like WhatsApp's
// "Viewed by" sheet, sliding up from the bottom).
// ============================================================

function openStatusViewersModal() {

    const update = currentStatusUpdate();
    const group = currentStatusGroup();
    if (!update || !group || !me || group.id !== me.id) return;

    clearTimeout(statusViewerTimer);

    const viewers = update.viewers || [];
    const likes = update.likes || [];
    const likedIds = new Set(likes.map(l => l.id));

    if ($id("statusViewersCount")) $id("statusViewersCount").textContent = String(viewers.length);

    const listEl = $id("statusViewersList");
    const emptyEl = $id("statusViewersEmpty");

    if (!viewers.length) {
        if (listEl) listEl.innerHTML = "";
        if (emptyEl) emptyEl.classList.remove("hidden");
    } else {
        if (emptyEl) emptyEl.classList.add("hidden");

        // people who liked show up first, most recent view first within
        // each group — same ordering WhatsApp uses for its viewer sheet
        const sorted = [...viewers].sort((a, b) => {
            const aLiked = likedIds.has(a.id) ? 1 : 0;
            const bLiked = likedIds.has(b.id) ? 1 : 0;
            if (aLiked !== bLiked) return bLiked - aLiked;
            return b.at - a.at;
        });

        if (listEl) {
            listEl.innerHTML = sorted.map(v => {
                const profile = usersOnline[v.id] || friendProfiles[v.id] || null;
                const avatarUrl = profile && profile.avatar;
                const liked = likedIds.has(v.id);

                return `
                    <div class="status-viewer-row">
                        <span class="modal-picker-avatar">${avatarMarkup(v.name, avatarUrl)}</span>
                        <span class="status-viewer-row-name">${escapeHtml(v.name || "Someone")}</span>
                        <span class="status-viewer-row-time">${v.at ? new Date(v.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : ""}</span>
                        ${liked ? `<i class="fa-solid fa-heart status-viewer-row-liked"></i>` : ""}
                    </div>
                `;
            }).join("");
        }
    }

    $id("statusViewersModal").classList.remove("hidden");
}

function closeStatusViewersModal() {
    if ($id("statusViewersModal")) $id("statusViewersModal").classList.add("hidden");
    // resume the story where it was, since opening the sheet paused it
    if (!$id("statusViewerOverlay").classList.contains("hidden")) playCurrentStatus();
}

if ($id("statusViewCountWrap")) {
    $id("statusViewCountWrap").addEventListener("click", openStatusViewersModal);
    $id("statusViewCountWrap").addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") openStatusViewersModal();
    });
}

if ($id("closeStatusViewersModal")) $id("closeStatusViewersModal").addEventListener("click", closeStatusViewersModal);
if ($id("statusViewersBackdrop")) $id("statusViewersBackdrop").addEventListener("click", closeStatusViewersModal);

if ($id("statusReplySendBtn")) {
    $id("statusReplySendBtn").addEventListener("click", () => {

        const input = $id("statusReplyInput");
        const text = input ? input.value.trim() : "";
        const update = currentStatusUpdate();
        const group = currentStatusGroup();

        if (!text || !update || !group) return;

        socket.emit("chat-message", {
            toId: group.id,
            text: `Replying to status: ${text}`
        });

        if (input) input.value = "";

    });
}


// ============================================================
// CALLS TAB
// ============================================================

function getCallHistory() {
    try {
        return JSON.parse(localStorage.getItem("siteChatCallHistory") || "[]");
    } catch (e) {
        return [];
    }
}

function logCallHistory(entry) {
    const list = getCallHistory();
    list.unshift(Object.assign({ time: Date.now() }, entry));
    localStorage.setItem("siteChatCallHistory", JSON.stringify(list.slice(0, 100)));
    renderCallHistory();
}

function renderCallHistory() {

    const listEl = $id("callHistoryList");
    const emptyEl = $id("noCallHistory");
    if (!listEl) return;

    const history = applyCallHistoryFilter(getCallHistory());

    listEl.querySelectorAll(".call-history-item").forEach(el => el.remove());

    if (!history.length) {
        if (emptyEl) emptyEl.classList.remove("hidden");
        return;
    }

    if (emptyEl) emptyEl.classList.add("hidden");

    history.forEach(entry => {
        const item = document.createElement("div");
        item.className = "find-friend-btn call-history-item" + (entry.direction === "missed" ? " missed" : "");
        const icon = entry.direction === "outgoing" ? "fa-arrow-up-right-from-square" : entry.direction === "missed" ? "fa-phone-slash" : "fa-arrow-down-left";
        item.innerHTML = `
            <span class="find-icon"><i class="fa-solid ${entry.callType === "video" ? "fa-video" : "fa-phone"}"></i></span>
            <span class="find-text">
                <strong>${escapeHtml(entry.name || "Unknown")}</strong>
                <small><i class="fa-solid ${icon}"></i> ${new Date(entry.time).toLocaleString()}</small>
            </span>
        `;
        item.addEventListener("click", () => {
            if (entry.id) {
                openChat(entry.id, entry.name, myGroups.get(entry.id));
                startCall(entry.callType || "audio");
            }
        });
        listEl.appendChild(item);
    });

}

if ($id("newCallBtn")) {
    $id("newCallBtn").addEventListener("click", () => {
        if (typeof openFindFriendPanel === "function") openFindFriendPanel();
    });
}

// best-effort call history logging, hooking the existing call events
socket.on("incoming-call", ({ fromId, fromName, callType }) => {
    logCallHistory({ id: fromId, name: fromName, callType, direction: "incoming" });
});

(function wireOutgoingCallLog() {
    if (audioCallBtn) {
        audioCallBtn.addEventListener("click", () => {
            if (activeChat && !activeChat.isGroup) logCallHistory({ id: activeChat.id, name: activeChat.name, callType: "audio", direction: "outgoing" });
        });
    }
    if (videoCallBtn) {
        videoCallBtn.addEventListener("click", () => {
            if (activeChat && !activeChat.isGroup) logCallHistory({ id: activeChat.id, name: activeChat.name, callType: "video", direction: "outgoing" });
        });
    }
})();

renderCallHistory();


// ============================================================
// CHANNELS
// ============================================================

let channelIconUrl = null;

function requestChannels() { socket.emit("get-channels"); }

function renderChannelsList(channels) {

    const listEl = $id("channelsList");
    if (!listEl) return;

    listEl.innerHTML = (channels || []).map(ch => `
        <div class="friend-item channel-item" data-id="${ch.id}">
            <span class="find-icon"><i class="fa-solid fa-bullhorn"></i></span>
            <span class="find-text"><strong>${escapeHtml(ch.name)}</strong></span>
        </div>
    `).join("");

    listEl.querySelectorAll(".channel-item").forEach(item => {
        item.addEventListener("click", () => {
            const ch = (channels || []).find(c => c.id === item.dataset.id);
            openChat(item.dataset.id, ch ? ch.name : "Channel", ch ? { memberIds: [], adminIds: [me.id], icon: ch.icon, description: ch.description } : null);
        });
    });

}

socket.on("channels-list", (channels) => renderChannelsList(channels));

if ($id("newChannelBtn")) {
    $id("newChannelBtn").addEventListener("click", () => {
        channelIconUrl = null;
        if ($id("newChannelNameInput")) $id("newChannelNameInput").value = "";
        if ($id("newChannelDescInput")) $id("newChannelDescInput").value = "";
        if ($id("channelIconInner")) { $id("channelIconInner").style.backgroundImage = ""; $id("channelIconInner").innerHTML = '<i class="fa-solid fa-bullhorn"></i>'; }
        openModal($id("newChannelModal"));
    });
}

if ($id("closeNewChannelModal")) $id("closeNewChannelModal").addEventListener("click", () => closeModal($id("newChannelModal")));

if ($id("channelIcon") && $id("channelIconInput")) {
    $id("channelIcon").addEventListener("click", () => $id("channelIconInput").click());
}

if ($id("channelIconInput")) {
    $id("channelIconInput").addEventListener("change", async () => {

        const file = $id("channelIconInput").files[0];
        if (!file) return;

        const formData = new FormData();
        formData.append("file", file);

        try {
            const res = await fetch("/upload", { method: "POST", body: formData });
            const data = await res.json();
            channelIconUrl = data.url;
            if ($id("channelIconInner")) {
                $id("channelIconInner").style.backgroundImage = `url("${data.url}")`;
                $id("channelIconInner").innerHTML = "";
            }
        } catch (err) {
            showNiceAlert("Couldn't upload that image.", { title: "Upload failed" });
        }

    });
}

if ($id("createChannelBtn")) {
    $id("createChannelBtn").addEventListener("click", () => {

        const name = $id("newChannelNameInput") ? $id("newChannelNameInput").value.trim() : "";

        if (!name) {
            showNiceAlert("Give your channel a name first.", { title: "Name required" });
            return;
        }

        socket.emit("create-channel", {
            name,
            description: $id("newChannelDescInput") ? $id("newChannelDescInput").value.trim() : "",
            icon: channelIconUrl
        });

        closeModal($id("newChannelModal"));

    });
}


// ============================================================
// COMMUNITIES
// ============================================================

let communityIconUrl = null;
let selectedCommunityGroups = new Set();

function requestCommunities() { socket.emit("get-communities"); }

function renderCommunitiesList(communities) {

    const listEl = $id("communitiesList");
    if (!listEl) return;

    listEl.innerHTML = (communities || []).map(c => `
        <div class="friend-item community-item" data-id="${c.id}">
            <span class="find-icon"><i class="fa-solid fa-people-roof"></i></span>
            <span class="find-text"><strong>${escapeHtml(c.name)}</strong></span>
        </div>
    `).join("");

    listEl.querySelectorAll(".community-item").forEach(item => {
        item.addEventListener("click", () => {
            const c = (communities || []).find(x => x.id === item.dataset.id);
            showNiceAlert(c ? c.description || "Community" : "Community", { title: c ? c.name : "Community", icon: "fa-people-roof" });
        });
    });

}

socket.on("communities-list", (communities) => renderCommunitiesList(communities));

if ($id("newCommunityBtn")) {
    $id("newCommunityBtn").addEventListener("click", () => {

        communityIconUrl = null;
        selectedCommunityGroups = new Set();

        if ($id("newCommunityNameInput")) $id("newCommunityNameInput").value = "";
        if ($id("newCommunityDescInput")) $id("newCommunityDescInput").value = "";
        if ($id("communityIconInner")) { $id("communityIconInner").style.backgroundImage = ""; $id("communityIconInner").innerHTML = '<i class="fa-solid fa-people-roof"></i>'; }

        const groupsList = $id("newCommunityGroupsList");
        if (groupsList) {
            const groups = Array.from(myGroups.values());
            groupsList.innerHTML = groups.length
                ? groups.map(g => `
                    <label class="modal-picker-item">
                        <input type="checkbox" data-id="${g.id}">
                        ${escapeHtml(g.name)}
                    </label>
                `).join("")
                : '<div class="add-participant-empty">No groups yet - create one first.</div>';

            groupsList.querySelectorAll("input[type=checkbox]").forEach(box => {
                box.addEventListener("change", () => {
                    if (box.checked) selectedCommunityGroups.add(box.dataset.id);
                    else selectedCommunityGroups.delete(box.dataset.id);
                });
            });
        }

        openModal($id("newCommunityModal"));

    });
}

if ($id("closeNewCommunityModal")) $id("closeNewCommunityModal").addEventListener("click", () => closeModal($id("newCommunityModal")));

if ($id("communityIcon") && $id("communityIconInput")) {
    $id("communityIcon").addEventListener("click", () => $id("communityIconInput").click());
}

if ($id("communityIconInput")) {
    $id("communityIconInput").addEventListener("change", async () => {

        const file = $id("communityIconInput").files[0];
        if (!file) return;

        const formData = new FormData();
        formData.append("file", file);

        try {
            const res = await fetch("/upload", { method: "POST", body: formData });
            const data = await res.json();
            communityIconUrl = data.url;
            if ($id("communityIconInner")) {
                $id("communityIconInner").style.backgroundImage = `url("${data.url}")`;
                $id("communityIconInner").innerHTML = "";
            }
        } catch (err) {
            showNiceAlert("Couldn't upload that image.", { title: "Upload failed" });
        }

    });
}

if ($id("createCommunityBtn")) {
    $id("createCommunityBtn").addEventListener("click", () => {

        const name = $id("newCommunityNameInput") ? $id("newCommunityNameInput").value.trim() : "";

        if (!name) {
            showNiceAlert("Give your community a name first.", { title: "Name required" });
            return;
        }

        socket.emit("create-community", {
            name,
            description: $id("newCommunityDescInput") ? $id("newCommunityDescInput").value.trim() : "",
            icon: communityIconUrl,
            groupIds: Array.from(selectedCommunityGroups)
        });

        closeModal($id("newCommunityModal"));

    });
}


// ============================================================
// HOOK INTO openChat() FOR WALLPAPER / SEARCH-BAR RESET
// ============================================================

(function wrapOpenChatForNewFeatures() {

    const originalOpenChat = openChat;

    openChat = function (...args) {

        originalOpenChat.apply(this, args);

        applyChatWallpaper();
        closeChatSearchBar();

        const muteOption = $id("muteChatOption");
        if (muteOption && activeChat) {
            const label = muteOption.querySelector("span");
            if (label) label.innerHTML = isChatMuted(activeChat.id)
                ? '<i class="fa-solid fa-bell"></i> Unmute notifications'
                : '<i class="fa-solid fa-bell-slash"></i> Mute notifications';
        }

    };

})();


// ============================================================
// INITIAL LOAD (once we've joined)
// ============================================================

socket.on("joined", () => {
    requestStatuses();
    requestChannels();
    requestCommunities();

    setupPushNotifications();

    // came here from a background notification tap (either the service
    // worker opened a new window with these params, or we're in an
    // already-open tab that just got postMessage'd instead - handle
    // whichever actually happens)
    const params = new URLSearchParams(window.location.search);
    const openChatId = params.get("openChat");
    const answerCallFromId = params.get("answerCall");

    if (openChatId) {
        openChatFromNotification(openChatId);
    } else if (answerCallFromId) {
        waitForIncomingOfferAndAnswer(answerCallFromId);
    }

    if (openChatId || answerCallFromId) {
        window.history.replaceState({}, "", window.location.pathname);
    }
});

// ---- keep the chat header on screen when the phone keyboard opens ----
(function fitAppAboveKeyboard() {
    const vv = window.visualViewport;
    if (!vv || !window.matchMedia("(pointer: coarse)").matches) return;

    const fit = () => {
        if (vv.scale > 1.01) return; // leave pinch-zoom alone
        const list = document.getElementById("messages");
        const atBottom = list && list.scrollHeight - list.scrollTop - list.clientHeight < 120;
        document.documentElement.style.setProperty("--app-height", `${vv.height}px`);
        document.documentElement.style.setProperty("--app-top", `${vv.offsetTop}px`); // iOS shifts the view
        if (atBottom) list.scrollTop = list.scrollHeight;
    };

    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    fit();
})();


// Mic blocked: let the phone's recorder (or file picker) supply the voice note
function offerPhoneRecorder() {
    const input = document.getElementById("fileInput");
    if (!input) return;
    const overlay = document.createElement("div");
    overlay.className = "forgot-modal-overlay";
    overlay.style.zIndex = "100000";
    overlay.innerHTML = `
        <div class="forgot-modal">
            <h2>Mic is blocked</h2>
            <p>You can still send a voice note using your phone.</p>
            <button class="forgot-modal-submit rec-yes">Record on phone</button>
            <button class="modal-secondary-btn rec-no">Not now</button>
        </div>`;
    document.body.appendChild(overlay);
    overlay.querySelector(".rec-no").addEventListener("click", () => overlay.remove());
    overlay.querySelector(".rec-yes").addEventListener("click", () => {
        overlay.remove();
        input.accept = "audio/*";
        input.setAttribute("capture", "user");
        pendingForcedKind = null;
        input.click();
    });
}


// ---- switch a one-to-one voice call to video ----
function showVideoLayout() {
    currentCallType = "video";
    if (remoteVideo) remoteVideo.style.display = "block";
    if (callRemoteAvatar) callRemoteAvatar.classList.add("hidden");
    if (floatingCallBubbleLabel) floatingCallBubbleLabel.textContent = "Video call";
}

async function switchToVideo() {
    if (!pc || !localStream || !callPartnerId || cameraTrack) return;
    if (groupPeers.size > 0) {
        showNiceAlert("Switching to video works in one-to-one calls only.", { title: "Video call", icon: "fa-video" });
        return;
    }
    if (!pc.remoteDescription || pc.signalingState !== "stable") return; // not answered yet

    const conn = pc;
    let track;
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" } });
        track = stream.getVideoTracks()[0];
    } catch (err) {
        showNiceAlert(mediaErrorMessage(err), { title: "Camera", icon: "fa-video" });
        return;
    }
    // the call may have ended while the permission prompt was open
    if (pc !== conn || conn.signalingState !== "stable" || cameraTrack) {
        track.stop();
        return;
    }

    cameraTrack = track;
    localStream.addTrack(track);
    conn.addTrack(track, localStream);
    showVideoLayout();
    if (localVideo) {
        localVideo.srcObject = localStream;
        localVideo.style.display = "block";
    }
    const button = document.getElementById("toVideoBtn");
    if (button) button.hidden = true;

    const offer = await conn.createOffer();
    await conn.setLocalDescription(boostAudioQuality(offer));
    socket.emit("call-renegotiate-offer", {
        toId: callPartnerId,
        offer: { type: conn.localDescription.type, sdp: conn.localDescription.sdp, toVideo: true }
    });
}

document.getElementById("toVideoBtn")?.addEventListener("click", switchToVideo);


// ============================================================
// MY STICKERS: loaded from the phone (remembered on this device)
// ============================================================
const MY_STICKERS_KEY = "siteChatMyStickers";

function loadMyStickers() {
    try {
        return JSON.parse(localStorage.getItem(MY_STICKERS_KEY) || "[]");
    } catch (e) {
        return [];
    }
}

function sendPhotoSticker(url) {
    if (!activeChat) return;
    pushRecentSticker(url);
    socket.emit("chat-message", { toId: activeChat.id, attachment: { kind: "sticker", url } });
    closeEmojiPanel();
}

// stickers loaded from the phone are kept in the browser's own database,
// and are only uploaded when one is actually sent
var phoneStickers = null; // null until read from the database

function stickerDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open("siteChatStickers", 1);
        req.onupgradeneeded = () => req.result.createObjectStore("stickers", { keyPath: "id" });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function stickerStore(mode, work) {
    const db = await stickerDb();
    return new Promise((resolve, reject) => {
        const tx = db.transaction("stickers", mode);
        const req = work(tx.objectStore("stickers"));
        tx.oncomplete = () => { db.close(); resolve(req && req.result); };
        tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    });
}

async function loadPhoneStickers() {
    try {
        const list = await stickerStore("readonly", store => store.getAll());
        list.forEach(item => { item.src = URL.createObjectURL(item.file); });
        phoneStickers = list.sort((a, b) => b.time - a.time);
    } catch (error) {
        console.error("Could not read saved stickers:", error);
        phoneStickers = [];
    }
    renderActiveStickerPack();
}
loadPhoneStickers();

function myStickersEmpty() {
    return phoneStickers !== null && !phoneStickers.length && !loadMyStickers().length;
}

// the phone asks the user to choose: a website cannot open WhatsApp's folder by itself
function pickPhoneStickers() {
    const input = document.createElement("input");
    input.type = "file";
    // a non-picture type in the list makes Android open Files, not the photo gallery
    input.accept = "image/webp,application/pdf";
    input.multiple = true;
    input.addEventListener("change", async () => {
        const known = new Set((phoneStickers || []).map(item => item.id));
        const added = Array.from(input.files)
            .filter(f => /\.webp$/i.test(f.name) && f.size <= 3 * 1024 * 1024)
            .map(f => ({ id: `${f.name}-${f.size}`, file: f, time: f.lastModified }))
            .filter(item => !known.has(item.id));
        if (!added.length) return;
        try {
            await stickerStore("readwrite", store => { added.forEach(item => store.put(item)); });
        } catch (error) {
            showNiceAlert("Your phone couldn't save those stickers. Try choosing fewer.", { title: "Stickers" });
            return;
        }
        await loadPhoneStickers();
    });
    input.click();
}

async function sendPhoneSticker(item) {
    if (!activeChat) return;
    const chat = activeChat;
    try {
        if (!item.url) {
            const form = new FormData();
            form.append("file", item.file, "sticker.webp");
            const res = await fetch("/upload", { method: "POST", body: form });
            const data = await res.json();
            if (!res.ok || !data.url) throw new Error("upload failed");
            item.url = data.url;
        }
        socket.emit("chat-message", { toId: chat.id, attachment: { kind: "sticker", url: item.url } });
        pushRecentSticker("phone:" + item.id);
        closeEmojiPanel();
    } catch (error) {
        showNiceAlert("Couldn't send the sticker. Try again.", { title: "Sticker" });
    }
}

function isStickerUrl(value) {
    return /^(https?:\/\/|\/)/.test(value);
}

function renderMyStickers() {
    (phoneStickers || []).forEach((item) => {
        addStickerTile(resolveSticker("phone:" + item.id), async () => {
            await stickerStore("readwrite", store => store.delete(item.id));
            URL.revokeObjectURL(item.src);
            phoneStickers = phoneStickers.filter(other => other !== item);
            renderActiveStickerPack();
        });
    });

    // stickers saved before this change
    loadMyStickers().forEach((url) => {
        addStickerTile(resolveSticker(url), () => {
            localStorage.setItem(MY_STICKERS_KEY, JSON.stringify(loadMyStickers().filter(u => u !== url)));
            renderActiveStickerPack();
        });
    });

    if (myStickersEmpty()) addStickerHint("Tap the folder again, then select your WhatsApp stickers.");
}

// a photo sticker inside the chat, with a button to keep a copy
function buildPhotoSticker(url) {
    const wrap = document.createElement("div");
    wrap.className = "sticker-msg-wrap";
    const img = document.createElement("img");
    img.src = url;
    img.alt = "Sticker";
    img.className = "photo-sticker";
    const open = () => openStickerSheet({ key: url, src: url });
    img.draggable = false;
    attachPress(img, open, open);
    wrap.append(img);
    return wrap;
}


// ============================================================
// CALL SCREEN EXTRAS: camera on/off, flip, more menu,
// raise hand, reactions, message, muted / camera-off labels
// ============================================================
function sendCallSignal(type, value) {
    const ids = new Set([callPartnerId, ...groupPeers.keys()]);
    ids.forEach(toId => { if (toId) socket.emit("call-signal", { toId, type, value }); });
}

(function setupCallExtras() {
    const overlay = document.getElementById("callOverlay");
    const win = overlay && overlay.querySelector(".call-window");
    if (!win) return;

    const byId = id => document.getElementById(id);
    const cameraBtn = byId("cameraBtn");
    const flipBtn = byId("flipCameraBtn");
    const moreBtn = byId("moreCallBtn");
    const sheet = byId("callMoreSheet");
    const handBtn = byId("raiseHandBtn");
    const peerNote = byId("callPeerNote");
    let facing = "user";
    let flipping = false;
    let handUp = false;
    let peerMuted = false;

    const setCameraIcon = on => {
        cameraBtn.querySelector("i").className = on ? "fa-solid fa-video" : "fa-solid fa-video-slash";
        cameraBtn.classList.toggle("recording", !on);
    };

    const syncVideoButtons = () => {
        const video = currentCallType === "video";
        cameraBtn.hidden = !video;
        flipBtn.hidden = !video;
    };

    const reset = () => {
        facing = "user";
        handUp = peerMuted = false;
        sheet.classList.add("hidden");
        handBtn.classList.remove("on");
        muteBtn.classList.remove("recording");
        muteBtn.querySelector("i").className = "fa-solid fa-microphone";
        setCameraIcon(true);
        peerNote.textContent = "";
    };

    new MutationObserver(() => {
        reset();
        if (overlay.dataset.callActive !== "true") return;
        speakerOn = currentCallType === "video";
        // currentCallType can be set just after the screen opens
        setTimeout(() => { syncVideoButtons(); applyCallVolume(); }, 0);
    }).observe(overlay, { attributes: true, attributeFilter: ["data-call-active"] });

    // a voice call switching to video
    if (remoteVideo) {
        new MutationObserver(syncVideoButtons)
            .observe(remoteVideo, { attributes: true, attributeFilter: ["style"] });
        remoteVideo.addEventListener("loadedmetadata", applyCallVolume);
    }

    cameraBtn.addEventListener("click", () => {
        const track = localStream && localStream.getVideoTracks()[0];
        if (!track) return;
        track.enabled = !track.enabled;
        setCameraIcon(track.enabled);
        sendCallSignal("camera", track.enabled);
    });

    flipBtn.addEventListener("click", async () => {
        if (flipping || screenShareStream || !localStream) return;
        const old = localStream.getVideoTracks()[0];
        if (!old) return;
        flipping = true;
        const stream = localStream;
        const open = mode => navigator.mediaDevices.getUserMedia({ video: { facingMode: mode } });
        const next = facing === "user" ? "environment" : "user";
        const wasOn = old.enabled;
        old.stop(); // many phones only allow one camera at a time
        let track = null;
        try {
            track = (await open(next)).getVideoTracks()[0];
            facing = next;
        } catch (error) {
            try { track = (await open(facing)).getVideoTracks()[0]; } catch (e) {}
        }
        flipping = false;
        if (!track) return;
        if (stream !== localStream) { track.stop(); return; } // call ended meanwhile
        track.enabled = wasOn;
        const connections = [pc, ...Array.from(groupPeers.values(), entry => entry.pc)].filter(Boolean);
        await Promise.all(connections.map(conn => {
            const sender = conn.getSenders().find(x => x.track === old);
            return sender ? sender.replaceTrack(track) : null;
        }));
        stream.removeTrack(old);
        stream.addTrack(track);
        cameraTrack = track;
        localVideo.srcObject = null;
        localVideo.srcObject = stream;
    });

    moreBtn.addEventListener("click", () => sheet.classList.toggle("hidden"));
    sheet.addEventListener("click", (e) => {
        if (e.target.closest("button")) sheet.classList.add("hidden");
    });

    handBtn.addEventListener("click", () => {
        handUp = !handUp;
        handBtn.classList.toggle("on", handUp);
        sendCallSignal("hand", handUp);
    });

    const floatEmoji = (emoji) => {
        const el = document.createElement("div");
        el.className = "call-reaction";
        el.textContent = emoji;
        win.appendChild(el);
        setTimeout(() => el.remove(), 2500);
    };

    sheet.querySelectorAll("[data-reaction]").forEach(btn => {
        btn.addEventListener("click", () => {
            floatEmoji(btn.dataset.reaction);
            sendCallSignal("reaction", btn.dataset.reaction);
        });
    });

    byId("callMessageBtn").addEventListener("click", () => byId("minimizeCallBtn").click());

    socket.on("call-signal", ({ fromId, fromName, type, value } = {}) => {
        if (fromId !== callPartnerId && !groupPeers.has(fromId)) return;
        const name = fromName || "Participant";
        if (type === "reaction") floatEmoji(String(value).slice(0, 4));
        if (type === "hand") peerNote.textContent = value ? `✋ ${name} raised their hand` : "";
        if (type === "muted") {
            peerMuted = !!value;
            peerNote.textContent = peerMuted ? `${name} muted their mic` : "";
        }
        if (type === "camera" && fromId === callPartnerId && callRemoteAvatar) {
            callRemoteAvatar.classList.toggle("hidden", !!value);
            remoteVideo.style.visibility = value ? "" : "hidden";
        }
    });
    new MutationObserver(() => { if (remoteVideo) remoteVideo.style.visibility = ""; })
        .observe(overlay, { attributes: true, attributeFilter: ["data-call-active"] });

    // decline an incoming call and reply with a message
    byId("replyCallBtn").addEventListener("click", () => {
        const fromId = pendingOffer && pendingOffer.fromId;
        if (!fromId) return;
        declineCallBtn.click();
        socket.emit("chat-message", { toId: fromId, text: "Can't talk now. I'll call you back." });
    });
})();


// ============================================================
// WHATSAPP-STYLE ADDITIONS (added)
// 1. Phone (system) notification sound + ringing
// 2. WhatsApp-style voice-note player (waveform, 1x/1.5x/2x)
// 3. View-once voice notes (toggle on the recording bar)
// 4. Video-call effects (filters, touch up, low light)
// 5. Call-log filters + missed-call logging
// 6. Swipe a message to reply
// ============================================================


// ------------------------------------------------------------
// 1. PHONE (SYSTEM) SOUNDS
// A website can't read the phone's ringtone file, but it CAN ask
// the phone to post a notification - and the phone then plays its
// own notification sound and vibration. That is what "Phone
// default" uses. If notifications are not allowed, the built-in
// tones are used instead so the user never gets silence.
// ------------------------------------------------------------

var phoneRingTimer = null;

function phoneSoundsAvailable() {
    return (
        "Notification" in window &&
        Notification.permission === "granted" &&
        "serviceWorker" in navigator
    );
}

function askPhoneSoundPermission() {
    try {
        if ("Notification" in window && Notification.permission === "default") {
            Notification.requestPermission();
        }
    } catch (error) { /* ignore */ }
}

async function postPhoneNotification(title, options) {
    try {
        const reg = await navigator.serviceWorker.getRegistration();
        if (!reg) return false;
        await reg.showNotification(title, options);
        return true;
    } catch (error) {
        return false;
    }
}

async function closePhoneNotifications(tag) {
    try {
        const reg = await navigator.serviceWorker.getRegistration();
        if (!reg) return;
        const list = await reg.getNotifications({ tag });
        list.forEach(n => n.close());
    } catch (error) { /* ignore */ }
}

function playPhoneMessageSound() {

    try { if (navigator.vibrate) navigator.vibrate([120, 60, 120]); } catch (error) { /* ignore */ }

    if (!phoneSoundsAvailable()) {
        askPhoneSoundPermission();
        NOTIFICATION_PRESETS.chime.play(getAudioCtx());
        return;
    }

    // when the page is in the background the normal system
    // notification for the message already makes the sound
    if (document.hidden) return;

    postPhoneNotification("New message", {
        body: "",
        tag: "phone-sound",
        renotify: true,
        silent: false,
        vibrate: [120, 60, 120],
        data: { type: "sound" }
    }).then(ok => {
        if (!ok) NOTIFICATION_PRESETS.chime.play(getAudioCtx());
        else setTimeout(() => closePhoneNotifications("phone-sound"), 1500);
    });
}

function startPhoneRing() {

    stopPhoneRing();

    const title = (incomingTitle && incomingTitle.textContent) || "Incoming call";
    const body = (incomingText && incomingText.textContent) || "";
    const pattern = [900, 500, 900, 500, 900];

    const ring = () => {
        try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (error) { /* ignore */ }
        postPhoneNotification(title, {
            body,
            tag: "incoming-call-ring",
            renotify: true,
            requireInteraction: true,
            silent: false,
            vibrate: pattern,
            data: { type: "call-ring" }
        });
    };

    ring();
    phoneRingTimer = setInterval(ring, 3500);
}

function stopPhoneRing() {

    if (phoneRingTimer) {
        clearInterval(phoneRingTimer);
        phoneRingTimer = null;
        try { if (navigator.vibrate) navigator.vibrate(0); } catch (error) { /* ignore */ }
        closePhoneNotifications("incoming-call-ring");
    }
}

function previewPhoneRing() {

    if (!phoneSoundsAvailable()) {
        askPhoneSoundPermission();
        RINGTONE_PRESETS.whatsapp.play(getAudioCtx());
        return;
    }

    try { if (navigator.vibrate) navigator.vibrate([900, 300, 900]); } catch (error) { /* ignore */ }

    postPhoneNotification("Ringtone preview", {
        body: "This is how an incoming call will sound",
        tag: "ring-preview",
        renotify: true,
        silent: false,
        vibrate: [900, 300, 900],
        data: { type: "sound" }
    }).then(() => setTimeout(() => closePhoneNotifications("ring-preview"), 2500));
}


// ------------------------------------------------------------
// 2. WHATSAPP-STYLE VOICE-NOTE PLAYER
// ------------------------------------------------------------

function fmtVoiceTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
}

function buildVoiceNotePlayer(url, opts) {

    opts = opts || {};

    const wrap = document.createElement("div");
    wrap.className = "voice-note-player";

    const audio = new Audio();
    audio.preload = "metadata";
    audio.src = url;

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "vn-play";
    playBtn.setAttribute("aria-label", "Play voice message");
    playBtn.innerHTML = '<i class="fa-solid fa-play"></i>';

    const mid = document.createElement("div");
    mid.className = "vn-mid";

    const wave = document.createElement("div");
    wave.className = "vn-wave";

    // deterministic pseudo-waveform so the same note always looks the same
    let seed = 7;
    for (let i = 0; i < url.length; i++) seed = (seed * 31 + url.charCodeAt(i)) % 9973;
    const bars = [];
    for (let i = 0; i < 34; i++) {
        seed = (seed * 9301 + 49297) % 233280;
        const bar = document.createElement("span");
        bar.style.height = (18 + Math.round((seed / 233280) * 82)) + "%";
        wave.appendChild(bar);
        bars.push(bar);
    }

    const dot = document.createElement("i");
    dot.className = "vn-dot";
    wave.appendChild(dot);

    const meta = document.createElement("div");
    meta.className = "vn-meta";

    const time = document.createElement("span");
    time.className = "vn-time";
    time.textContent = "0:00";

    const speedBtn = document.createElement("button");
    speedBtn.type = "button";
    speedBtn.className = "voice-speed-btn vn-speed";
    speedBtn.textContent = "1x";
    speedBtn.hidden = true;

    meta.appendChild(time);
    meta.appendChild(speedBtn);
    mid.appendChild(wave);
    mid.appendChild(meta);
    wrap.appendChild(playBtn);
    wrap.appendChild(mid);

    // recorded webm files report an infinite duration until seeked to the end
    let fixedDuration = false;
    audio.addEventListener("loadedmetadata", () => {
        if (audio.duration === Infinity && !fixedDuration) {
            fixedDuration = true;
            audio.currentTime = 1e101;
            audio.addEventListener("timeupdate", function fix() {
                audio.removeEventListener("timeupdate", fix);
                audio.currentTime = 0;
                time.textContent = fmtVoiceTime(audio.duration);
            });
        } else {
            time.textContent = fmtVoiceTime(audio.duration);
        }
    });

    const paint = () => {
        const d = audio.duration;
        const frac = isFinite(d) && d > 0 ? audio.currentTime / d : 0;
        const upto = Math.round(frac * bars.length);
        bars.forEach((b, i) => b.classList.toggle("played", i < upto));
        dot.style.left = (frac * 100) + "%";
        time.textContent = audio.paused && audio.currentTime === 0
            ? fmtVoiceTime(audio.duration)
            : fmtVoiceTime(audio.currentTime);
    };

    audio.addEventListener("timeupdate", paint);

    audio.addEventListener("play", () => {
        // only one voice note plays at a time
        document.querySelectorAll(".voice-note-player").forEach(other => {
            if (other !== wrap && other._audio && !other._audio.paused) other._audio.pause();
        });
        playBtn.innerHTML = '<i class="fa-solid fa-pause"></i>';
        speedBtn.hidden = false;
    });

    audio.addEventListener("pause", () => {
        playBtn.innerHTML = '<i class="fa-solid fa-play"></i>';
    });

    audio.addEventListener("ended", () => {
        audio.currentTime = 0;
        speedBtn.hidden = true;
        paint();
    });

    playBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (audio.paused) audio.play().catch(() => {});
        else audio.pause();
    });

    wave.addEventListener("click", (e) => {
        e.stopPropagation();
        const rect = wave.getBoundingClientRect();
        const d = audio.duration;
        if (!isFinite(d) || !rect.width) return;
        audio.currentTime = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)) * d;
        paint();
    });

    const speeds = [1, 1.5, 2];
    let speedIdx = 0;

    speedBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        speedIdx = (speedIdx + 1) % speeds.length;
        audio.playbackRate = speeds[speedIdx];
        speedBtn.textContent = speeds[speedIdx] + "x";
    });

    wrap._audio = audio;

    if (opts.autoplay) audio.play().catch(() => {});

    return wrap;
}


// ------------------------------------------------------------
// 3. VIEW-ONCE VOICE NOTES (toggle on the recording bar)
// ------------------------------------------------------------

var pendingVoiceViewOnce = false;

function voiceViewOnceFlag() {

    const flag = pendingVoiceViewOnce && !!activeChat && !activeChat.isGroup;
    pendingVoiceViewOnce = false;

    const btn = document.getElementById("recViewOnceBtn");
    if (btn) {
        btn.classList.remove("active");
        btn.setAttribute("aria-pressed", "false");
    }

    return flag;
}

(function wireRecordingViewOnce() {

    const btn = document.getElementById("recViewOnceBtn");
    const bar = document.getElementById("recordingBar");
    if (!btn || !bar) return;

    btn.addEventListener("click", () => {
        pendingVoiceViewOnce = !pendingVoiceViewOnce;
        btn.classList.toggle("active", pendingVoiceViewOnce);
        btn.setAttribute("aria-pressed", String(pendingVoiceViewOnce));
    });

    // show only in one-to-one chats (same rule as photos/videos).
    // The choice starts off every time a new recording begins; it is
    // cleared when the note is sent (voiceViewOnceFlag) or cancelled.
    let wasOpen = false;

    new MutationObserver(() => {
        const open = !bar.classList.contains("hidden");
        if (open && !wasOpen) {
            pendingVoiceViewOnce = false;
            btn.classList.remove("active");
            btn.setAttribute("aria-pressed", "false");
        }
        wasOpen = open;
        btn.hidden = !(open && !!activeChat && !activeChat.isGroup);
    }).observe(bar, { attributes: true, attributeFilter: ["class"] });

    const cancelBtn = document.getElementById("cancelRecBtn");
    if (cancelBtn) {
        cancelBtn.addEventListener("click", () => {
            pendingVoiceViewOnce = false;
            btn.classList.remove("active");
            btn.setAttribute("aria-pressed", "false");
        });
    }

})();


// ------------------------------------------------------------
// 4. VIDEO-CALL EFFECTS (filters, touch up, low light)
// The camera is drawn onto a canvas with the chosen effect and the
// canvas video replaces the camera track being sent, so the other
// person sees the effect too.
// ------------------------------------------------------------

var CALL_FILTERS = {
    none:    { label: "Original", css: "" },
    warm:    { label: "Warm",     css: "sepia(0.25) saturate(1.3) hue-rotate(-10deg) brightness(1.05)" },
    cool:    { label: "Cool",     css: "saturate(1.1) hue-rotate(15deg) brightness(1.03) contrast(1.05)" },
    mono:    { label: "Black & white", css: "grayscale(1) contrast(1.1)" },
    vintage: { label: "Vintage",  css: "sepia(0.6) contrast(0.95) brightness(1.05)" },
    vivid:   { label: "Vivid",    css: "saturate(1.6) contrast(1.1)" },
    dim:     { label: "Dim",      css: "brightness(0.75) contrast(1.05)" },
    dream:   { label: "Dreamy",   css: "blur(0.6px) brightness(1.1) saturate(1.2)" }
};

var callEffect = { filter: "none", touchUp: false, lowLight: false };

var fxCanvas = null;
var fxCtx = null;
var fxVideo = null;
var fxStream = null;
var fxTrack = null;
var fxTimer = null;
var fxSourceTrack = null;
var fxTick = 0;

function callEffectsSupported() {
    try {
        const c = document.createElement("canvas");
        const x = c.getContext("2d");
        return !!(x && "filter" in x && typeof c.captureStream === "function");
    } catch (error) {
        return false;
    }
}

function callEffectIsOn() {
    return callEffect.filter !== "none" || callEffect.touchUp || callEffect.lowLight;
}

function currentFxFilterCss() {
    const parts = [];
    if (callEffect.lowLight) parts.push("brightness(1.35) contrast(1.1) saturate(1.1)");
    const f = CALL_FILTERS[callEffect.filter];
    if (f && f.css) parts.push(f.css);
    return parts.join(" ") || "none";
}

function fxDrawFrame() {

    if (!fxCtx || !fxVideo) return;

    // follow the camera if it was flipped / swapped during the call
    if (cameraTrack && cameraTrack !== fxSourceTrack) {
        fxSourceTrack = cameraTrack;
        fxVideo.srcObject = new MediaStream([cameraTrack]);
        fxVideo.play().catch(() => {});
    }

    if (fxVideo.readyState < 2) return;

    const w = fxVideo.videoWidth || 640;
    const h = fxVideo.videoHeight || 480;

    if (fxCanvas.width !== w || fxCanvas.height !== h) {
        fxCanvas.width = w;
        fxCanvas.height = h;
    }

    fxCtx.filter = currentFxFilterCss();
    fxCtx.drawImage(fxVideo, 0, 0, w, h);

    if (callEffect.touchUp) {
        // softens the picture slightly, like WhatsApp's "Touch up"
        fxCtx.save();
        fxCtx.globalAlpha = 0.4;
        fxCtx.filter = currentFxFilterCss() + " blur(2.5px) brightness(1.05)";
        fxCtx.drawImage(fxVideo, 0, 0, w, h);
        fxCtx.restore();
    }

    // keep the sent / previewed video on the effect track if another
    // part of the call code swapped it back to the raw camera
    fxTick++;
    if (fxTick % 15 === 0 && !screenShareStream && pc) {
        const sender = pc.getSenders().find(s => s.track && s.track.kind === "video");
        if (sender && fxTrack && sender.track !== fxTrack) sender.replaceTrack(fxTrack).catch(() => {});
        if (localVideo && fxStream && localVideo.srcObject !== fxStream) localVideo.srcObject = fxStream;
    }
}

async function refreshCallEffects() {

    if (!callEffectIsOn()) {
        await stopCallEffects(true);
        return;
    }

    if (!pc || currentCallType !== "video" || !cameraTrack) {
        showNiceAlert("Effects can be used during a video call.", { title: "Effects", icon: "fa-wand-magic-sparkles" });
        callEffect = { filter: "none", touchUp: false, lowLight: false };
        syncCallEffectsSheet();
        return;
    }

    if (!callEffectsSupported()) {
        showNiceAlert("This browser can't apply video effects. Chrome on Android and desktop browsers can.", { title: "Effects", icon: "fa-wand-magic-sparkles" });
        callEffect = { filter: "none", touchUp: false, lowLight: false };
        syncCallEffectsSheet();
        return;
    }

    if (!fxTrack) {

        fxCanvas = document.createElement("canvas");
        fxCanvas.width = 640;
        fxCanvas.height = 480;
        fxCtx = fxCanvas.getContext("2d");

        fxVideo = document.createElement("video");
        fxVideo.muted = true;
        fxVideo.playsInline = true;
        fxSourceTrack = cameraTrack;
        fxVideo.srcObject = new MediaStream([cameraTrack]);
        await fxVideo.play().catch(() => {});

        fxStream = fxCanvas.captureStream(30);
        fxTrack = fxStream.getVideoTracks()[0];
        fxTimer = setInterval(fxDrawFrame, 33);
        fxDrawFrame();
    }

    if (screenShareStream) return; // applied automatically once sharing stops

    const sender = pc.getSenders().find(s => s.track && s.track.kind === "video");
    if (sender) await sender.replaceTrack(fxTrack).catch(() => {});
    if (localVideo) localVideo.srcObject = fxStream;
}

async function stopCallEffects(restoreCamera) {

    if (fxTimer) {
        clearInterval(fxTimer);
        fxTimer = null;
    }

    const hadTrack = !!fxTrack;

    if (restoreCamera && hadTrack && pc && cameraTrack && !screenShareStream) {
        const sender = pc.getSenders().find(s => s.track && s.track.kind === "video");
        if (sender) await sender.replaceTrack(cameraTrack).catch(() => {});
        if (localVideo && localStream) localVideo.srcObject = localStream;
    }

    if (fxTrack) fxTrack.stop();

    fxTrack = null;
    fxStream = null;
    fxCanvas = null;
    fxCtx = null;
    fxSourceTrack = null;

    if (fxVideo) {
        fxVideo.srcObject = null;
        fxVideo = null;
    }
}

function resetCallEffects() {
    callEffect = { filter: "none", touchUp: false, lowLight: false };
    stopCallEffects(false);
    syncCallEffectsSheet();
    const sheet = document.getElementById("callEffectsSheet");
    if (sheet) sheet.classList.add("hidden");
}

function syncCallEffectsSheet() {

    const sheet = document.getElementById("callEffectsSheet");
    if (!sheet) return;

    sheet.querySelectorAll("[data-fx-filter]").forEach(btn => {
        btn.classList.toggle("on", btn.dataset.fxFilter === callEffect.filter);
    });

    const touch = sheet.querySelector("[data-fx-toggle=\"touchUp\"]");
    const low = sheet.querySelector("[data-fx-toggle=\"lowLight\"]");
    if (touch) touch.classList.toggle("on", callEffect.touchUp);
    if (low) low.classList.toggle("on", callEffect.lowLight);
}

(function wireCallEffects() {

    const sheet = document.getElementById("callEffectsSheet");
    const openBtn = document.getElementById("callEffectsBtn");
    const moreSheet = document.getElementById("callMoreSheet");
    if (!sheet || !openBtn) return;

    const row = sheet.querySelector(".fx-filter-row");

    Object.entries(CALL_FILTERS).forEach(([key, f]) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "fx-chip";
        chip.dataset.fxFilter = key;
        chip.textContent = f.label;
        chip.addEventListener("click", () => {
            callEffect.filter = key;
            syncCallEffectsSheet();
            refreshCallEffects();
        });
        row.appendChild(chip);
    });

    sheet.querySelectorAll("[data-fx-toggle]").forEach(btn => {
        btn.addEventListener("click", () => {
            const k = btn.dataset.fxToggle;
            callEffect[k] = !callEffect[k];
            syncCallEffectsSheet();
            refreshCallEffects();
        });
    });

    sheet.querySelector(".fx-close").addEventListener("click", () => sheet.classList.add("hidden"));

    openBtn.addEventListener("click", () => {
        if (moreSheet) moreSheet.classList.add("hidden");
        if (currentCallType !== "video") {
            showNiceAlert("Effects can be used during a video call.", { title: "Effects", icon: "fa-wand-magic-sparkles" });
            return;
        }
        syncCallEffectsSheet();
        sheet.classList.remove("hidden");
    });

})();


// ------------------------------------------------------------
// 5. CALL-LOG FILTERS + MISSED-CALL LOGGING
// ------------------------------------------------------------

var callHistoryFilter = "all";

function applyCallHistoryFilter(list) {

    const emptyTitle = document.querySelector("#noCallHistory strong");
    const emptyText = document.querySelector("#noCallHistory span");

    const flt = callHistoryFilter || "all";

    let out = list;

    if (flt === "missed") out = list.filter(e => e.direction === "missed");
    else if (flt === "voice") out = list.filter(e => e.callType !== "video");
    else if (flt === "video") out = list.filter(e => e.callType === "video");

    const names = { all: "No recent calls", missed: "No missed calls", voice: "No voice calls", video: "No video calls" };
    if (emptyTitle) emptyTitle.textContent = names[flt] || names.all;
    if (emptyText) emptyText.textContent = flt === "all"
        ? "Your call history will appear here."
        : "Nothing matches this filter.";

    return out;
}

(function wireCallFilterChips() {

    const wrap = document.getElementById("callFilterChips");
    if (!wrap) return;

    wrap.querySelectorAll("[data-call-filter]").forEach(chip => {
        chip.addEventListener("click", () => {
            callHistoryFilter = chip.dataset.callFilter;
            wrap.querySelectorAll("[data-call-filter]").forEach(c => c.classList.toggle("active", c === chip));
            renderCallHistory();
        });
    });

})();

// an incoming call that the caller hung up on before it was answered
function markMissedCallIfRinging() {

    if (!pendingOffer || !incomingCall || incomingCall.classList.contains("hidden")) return;

    const list = getCallHistory();
    const entry = list.find(e => e.direction === "incoming" && e.id === pendingOffer.fromId);

    if (entry) {
        entry.direction = "missed";
        localStorage.setItem("siteChatCallHistory", JSON.stringify(list));
        renderCallHistory();
    }
}


// ------------------------------------------------------------
// 6. SWIPE A MESSAGE TO REPLY
// ------------------------------------------------------------

(function wireSwipeToReply() {

    const list = document.getElementById("messages");
    if (!list) return;

    let row = null;
    let startX = 0;
    let startY = 0;
    let dx = 0;
    let locked = false;

    list.addEventListener("touchstart", (e) => {
        const t = e.touches[0];
        row = e.target.closest("[data-message-id]");
        startX = t.clientX;
        startY = t.clientY;
        dx = 0;
        locked = false;
    }, { passive: true });

    list.addEventListener("touchmove", (e) => {

        if (!row || locked) return;

        const t = e.touches[0];
        dx = t.clientX - startX;
        const dy = t.clientY - startY;

        if (Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 10) {
            locked = true;
            row.style.transform = "";
            return;
        }

        if (dx > 0) {
            row.style.transition = "none";
            row.style.transform = `translateX(${Math.min(dx, 70)}px)`;
        }

    }, { passive: true });

    list.addEventListener("touchend", () => {

        if (!row) return;

        row.style.transition = "transform .18s ease";
        row.style.transform = "";

        if (!locked && dx > 60 && activeChat) {
            const id = row.dataset.messageId;
            const msg = (conversations[activeChat.id] || []).find(m => String(m.id) === String(id));
            if (msg && typeof startReply === "function") startReply(msg);
        }

        row = null;
    });

})();

// "Phone default" needs notification permission to use the phone's own
// sound - ask on the first tap if it hasn't been decided yet.
document.addEventListener("click", function askOnce() {
    if (getSoundChoice("Ringtone") === "device" || getSoundChoice("Notification") === "device") {
        askPhoneSoundPermission();
    }
}, { once: true });