import fs from "node:fs";
import path from "node:path";
export class TdlibTelegramAdapter {
    bus;
    config;
    sessions = new Map();
    constructor(bus, config) {
        this.bus = bus;
        this.config = config;
    }
    async createSession(sessionId) {
        const client = await this.buildClient(sessionId);
        const session = {
            info: {
                sessionId,
                authState: "wait_phone_number",
                createdAt: Date.now(),
            },
            client,
            chatsCache: new Map(),
        };
        this.sessions.set(sessionId, session);
        client.on("update", (update) => {
            void this.handleUpdate(sessionId, update);
        });
        client.on("error", (error) => {
            this.emit(sessionId, "errors", { message: error.message });
        });
        try {
            await client.connect();
        }
        catch (error) {
            this.sessions.delete(sessionId);
            throw this.formatTdlibLoadError(error);
        }
        this.emit(sessionId, "auth_state", { authState: "wait_phone_number" });
    }
    async destroySession(sessionId) {
        const session = this.sessions.get(sessionId);
        if (!session) {
            return;
        }
        await session.client.close();
        this.sessions.delete(sessionId);
        this.bus.clear(sessionId);
    }
    getSessionInfo(sessionId) {
        return this.mustGetSession(sessionId).info;
    }
    async setPhoneNumber(sessionId, phoneNumber) {
        const session = this.mustGetSession(sessionId);
        session.info.qrLink = undefined;
        await session.client.invoke({
            _: "setAuthenticationPhoneNumber",
            phone_number: phoneNumber,
            settings: {
                _: "phoneNumberAuthenticationSettings",
                allow_flash_call: false,
                allow_missed_call: false,
                is_current_phone_number: false,
            },
        });
    }
    async startQrAuthentication(sessionId) {
        const session = this.mustGetSession(sessionId);
        await session.client.invoke({
            _: "requestQrCodeAuthentication",
            other_user_ids: [],
        });
        session.info.authState = "wait_other_device_confirmation";
        this.emit(sessionId, "auth_state", {
            authState: session.info.authState,
            qrLink: session.info.qrLink,
        });
    }
    async submitCode(sessionId, code) {
        const session = this.mustGetSession(sessionId);
        session.info.qrLink = undefined;
        await session.client.invoke({
            _: "checkAuthenticationCode",
            code,
        });
    }
    async submitPassword(sessionId, password) {
        const session = this.mustGetSession(sessionId);
        session.info.qrLink = undefined;
        await session.client.invoke({
            _: "checkAuthenticationPassword",
            password,
        });
    }
    async listChats(sessionId, limit = 100) {
        const session = this.mustGetSession(sessionId);
        const requestedLimit = Math.min(Math.max(limit * 6, 500), 2000);
        const cachedChats = [...session.chatsCache.values()].sort((a, b) => (b.lastMessageTs ?? 0) - (a.lastMessageTs ?? 0));
        const allChatIds = new Set();
        for (const listType of ["chatListMain", "chatListArchive"]) {
            await this.preloadChats(session, listType, 6);
            const result = await session.client.invoke({
                _: "getChats",
                chat_list: {
                    _: listType,
                },
                limit: requestedLimit,
            });
            const chatIds = (result?.chat_ids ?? []);
            for (const chatId of chatIds) {
                allChatIds.add(chatId);
            }
        }
        const chatIds = [...allChatIds];
        if (chatIds.length === 0) {
            const fallback = cachedChats.slice(0, limit);
            this.emit(sessionId, "chats_updated", { chats: fallback });
            return fallback;
        }
        const chats = [];
        const chunkSize = 20;
        const privateTarget = Math.max(limit * 2, limit);
        for (let index = 0; index < chatIds.length; index += chunkSize) {
            const chunk = chatIds.slice(index, index + chunkSize);
            const mappedChunk = await Promise.all(chunk.map(async (chatId) => {
                try {
                    const chat = await session.client.invoke({
                        _: "getChat",
                        chat_id: chatId,
                    });
                    return this.mapChat(chat);
                }
                catch {
                    return null;
                }
            }));
            for (const mapped of mappedChunk) {
                if (!mapped || mapped.isPrivate === false) {
                    continue;
                }
                session.chatsCache.set(mapped.id, mapped);
                chats.push(mapped);
            }
            if (chats.length >= privateTarget) {
                break;
            }
        }
        const sorted = (chats.length > 0 ? chats : cachedChats)
            .sort((a, b) => (b.lastMessageTs ?? 0) - (a.lastMessageTs ?? 0))
            .slice(0, limit);
        this.emit(sessionId, "chats_updated", { chats: sorted });
        return sorted;
    }
    async getChatHistory(sessionId, chatId, limit, fromMessageId) {
        const session = this.mustGetSession(sessionId);
        const response = await session.client.invoke({
            _: "getChatHistory",
            chat_id: chatId,
            from_message_id: fromMessageId ?? 0,
            offset: 0,
            limit,
            only_local: false,
        });
        const result = (response?.messages ?? [])
            .map((message) => this.mapMessage(session, chatId, message))
            .filter((message) => Boolean(message))
            .sort((a, b) => a.timestamp - b.timestamp);
        this.emit(sessionId, "history_loaded", { chatId, count: result.length });
        return result;
    }
    async getChatHistoryByDate(sessionId, chatId, range) {
        const session = this.mustGetSession(sessionId);
        const inRange = [];
        let fromMessageId = 0;
        let keepLoading = true;
        let iteration = 0;
        while (keepLoading && iteration < 40) {
            iteration += 1;
            const response = await session.client.invoke({
                _: "getChatHistory",
                chat_id: chatId,
                from_message_id: fromMessageId,
                offset: 0,
                limit: 100,
                only_local: false,
            });
            const messages = (response?.messages ?? []);
            if (messages.length === 0) {
                break;
            }
            for (const rawMessage of messages) {
                const mapped = this.mapMessage(session, chatId, rawMessage);
                if (!mapped) {
                    continue;
                }
                if (mapped.timestamp >= range.startTs && mapped.timestamp <= range.endTs) {
                    inRange.push(mapped);
                }
            }
            const oldest = messages[messages.length - 1];
            const oldestTs = Number(oldest?.date ?? 0) * 1000;
            if (oldestTs < range.startTs) {
                keepLoading = false;
            }
            fromMessageId = Number(oldest?.id ?? 0);
            if (fromMessageId === 0) {
                break;
            }
        }
        const deduped = new Map();
        for (const message of inRange) {
            deduped.set(message.id, message);
        }
        const result = [...deduped.values()].sort((a, b) => a.timestamp - b.timestamp);
        this.emit(sessionId, "history_loaded", { chatId, count: result.length, mode: "range" });
        return result;
    }
    async getMessagesByIds(sessionId, chatId, ids) {
        const session = this.mustGetSession(sessionId);
        if (ids.length === 0) {
            return [];
        }
        const response = await session.client.invoke({
            _: "getMessages",
            chat_id: chatId,
            message_ids: ids,
        });
        return (response?.messages ?? [])
            .map((message) => this.mapMessage(session, chatId, message))
            .filter((message) => Boolean(message))
            .sort((a, b) => a.timestamp - b.timestamp);
    }
    subscribe(sessionId, listener) {
        return this.bus.subscribe(sessionId, listener);
    }
    async buildClient(sessionId) {
        const tdlModule = await import("tdl");
        const addonModule = await import("tdl-tdlib-addon");
        const ClientCtor = tdlModule.Client;
        const TDLibCtor = addonModule.TDLib;
        const sessionDir = path.join(this.config.dataDir, sessionId);
        const dbDir = path.join(sessionDir, "db");
        const filesDir = path.join(sessionDir, "files");
        fs.mkdirSync(dbDir, { recursive: true });
        fs.mkdirSync(filesDir, { recursive: true });
        const resolvedTdlibPath = this.resolveTdlibPath();
        let tdlibInstance;
        try {
            tdlibInstance = resolvedTdlibPath ? new TDLibCtor(resolvedTdlibPath) : new TDLibCtor();
        }
        catch (error) {
            throw this.formatTdlibLoadError(error);
        }
        const client = new ClientCtor(tdlibInstance, {
            apiId: this.config.apiId,
            apiHash: this.config.apiHash,
            databaseDirectory: dbDir,
            filesDirectory: filesDir,
            useDatabase: true,
            useFileDatabase: true,
            useChatInfoDatabase: true,
            useMessageDatabase: true,
            enableStorageOptimizer: true,
        });
        return client;
    }
    resolveTdlibPath() {
        const explicitPaths = [this.config.tdlibPath, process.env.TDLIB_LIBRARY_PATH].filter((value) => Boolean(value && value.trim()));
        for (const candidate of explicitPaths) {
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }
        const commonMacPaths = [
            "/opt/homebrew/lib/libtdjson.dylib",
            "/usr/local/lib/libtdjson.dylib",
            "/usr/lib/libtdjson.dylib",
        ];
        for (const candidate of commonMacPaths) {
            if (fs.existsSync(candidate)) {
                return candidate;
            }
        }
        return undefined;
    }
    formatTdlibLoadError(error) {
        const message = error instanceof Error ? error.message : String(error);
        const likelyMissingNativeLibrary = message.includes("Dynamic Loading Error") || message.includes("libtdjson");
        if (!likelyMissingNativeLibrary) {
            return error instanceof Error ? error : new Error("TDLib initialization failed");
        }
        return new Error("TDLib native library (libtdjson.dylib) is missing. Install TDLib and set TDLIB_LIBRARY_PATH, " +
            "for example: /opt/homebrew/lib/libtdjson.dylib. You can also switch to TDLIB_MODE=mock to test without Telegram.");
    }
    async handleUpdate(sessionId, update) {
        if (!update || typeof update !== "object") {
            return;
        }
        const session = this.sessions.get(sessionId);
        if (!session) {
            return;
        }
        if (update._ === "updateAuthorizationState") {
            const authState = this.mapAuthState(update.authorization_state);
            session.info.authState = authState;
            session.info.qrLink =
                authState === "wait_other_device_confirmation"
                    ? String(update.authorization_state?.link ?? "")
                    : undefined;
            this.emit(sessionId, "auth_state", {
                authState,
                qrLink: session.info.qrLink,
            });
            if (authState === "ready") {
                try {
                    const me = await session.client.invoke({ _: "getMe" });
                    session.myUserId = Number(me?.id ?? 0);
                    await this.listChats(sessionId, 100);
                }
                catch (error) {
                    this.emit(sessionId, "errors", {
                        message: error instanceof Error ? error.message : "Failed to load profile",
                    });
                }
            }
            return;
        }
        if (update._ === "updateNewMessage") {
            const chatId = Number(update.message?.chat_id ?? 0);
            const mapped = this.mapMessage(session, chatId, update.message);
            if (!mapped) {
                return;
            }
            this.emit(sessionId, "message_received", {
                chatId,
                message: mapped,
            });
            return;
        }
        if (update._ === "updateNewChat" || update._ === "updateChatLastMessage") {
            try {
                const chats = await this.listChats(sessionId, 100);
                this.emit(sessionId, "chats_updated", { chats });
            }
            catch (error) {
                this.emit(sessionId, "errors", {
                    message: error instanceof Error ? error.message : "Failed to refresh chats",
                });
            }
        }
    }
    mapAuthState(rawState) {
        const state = rawState?._;
        switch (state) {
            case "authorizationStateWaitPhoneNumber":
                return "wait_phone_number";
            case "authorizationStateWaitOtherDeviceConfirmation":
                return "wait_other_device_confirmation";
            case "authorizationStateWaitCode":
                return "wait_code";
            case "authorizationStateWaitPassword":
                return "wait_password";
            case "authorizationStateReady":
                return "ready";
            default:
                return "closed";
        }
    }
    mapChat(chat) {
        const lastMessageTs = Number(chat?.last_message?.date ?? 0) * 1000;
        return {
            id: Number(chat?.id ?? 0),
            title: String(chat?.title ?? "Unknown chat"),
            unreadCount: Number(chat?.unread_count ?? 0),
            lastMessageSnippet: this.extractMessageText(chat?.last_message),
            lastMessageTs: Number.isFinite(lastMessageTs) ? lastMessageTs : undefined,
            isPrivate: this.isPrivateChat(chat),
        };
    }
    mapMessage(session, chatId, message) {
        const text = this.extractMessageText(message);
        const senderUserId = this.extractSenderUserId(message?.sender_id);
        const senderLabel = senderUserId !== null && senderUserId === session.myUserId ? "Me" : "Other";
        return {
            id: Number(message?.id ?? 0),
            chatId,
            senderLabel,
            senderId: senderUserId ?? undefined,
            text,
            timestamp: Number(message?.date ?? 0) * 1000,
        };
    }
    extractSenderUserId(senderId) {
        if (!senderId || typeof senderId !== "object") {
            return null;
        }
        const type = this.readTdType(senderId);
        if (type === "messageSenderUser") {
            return Number(senderId.user_id ?? 0);
        }
        return null;
    }
    extractMessageText(message) {
        const content = message?.content;
        if (!content || typeof content !== "object") {
            return "[Unsupported message]";
        }
        const contentType = this.readTdType(content);
        if (contentType === "messageText") {
            return String(content.text?.text ?? "").trim() || "[Text message]";
        }
        if (contentType === "messagePhoto") {
            return String(content.caption?.text ?? "").trim() || "[Photo]";
        }
        if (contentType === "messageDocument") {
            return String(content.caption?.text ?? "").trim() || "[Document]";
        }
        if (contentType === "messageVideo") {
            return String(content.caption?.text ?? "").trim() || "[Video]";
        }
        if (contentType === "messageAudio") {
            return String(content.caption?.text ?? "").trim() || "[Audio]";
        }
        if (contentType === "messageAnimation") {
            return String(content.caption?.text ?? "").trim() || "[GIF]";
        }
        if (contentType === "messageVoiceNote") {
            return "[Voice message]";
        }
        if (contentType === "messageSticker") {
            return "[Sticker]";
        }
        if (contentType === "messageCall") {
            return "[Call]";
        }
        if (contentType === "messageChatAddMembers") {
            return "[Members added]";
        }
        if (contentType === "messageChatDeleteMember") {
            return "[Member removed]";
        }
        if (contentType === "messagePinMessage") {
            return "[Pinned message]";
        }
        return `[${String(contentType ?? "Unsupported message")}]`;
    }
    isPrivateChat(chat) {
        const chatType = chat?.type;
        const typeName = this.readTdType(chatType);
        const normalizedType = String(typeName ?? "").toLowerCase();
        if (normalizedType.includes("private") || normalizedType.includes("secret")) {
            return true;
        }
        if (normalizedType.includes("basicgroup") ||
            normalizedType.includes("supergroup") ||
            normalizedType.includes("channel")) {
            return false;
        }
        if (chatType && typeof chatType === "object") {
            if (this.hasPositiveId(chatType.user_id) ||
                this.hasPositiveId(chatType.userId) ||
                this.hasPositiveId(chatType.secret_chat_id) ||
                this.hasPositiveId(chatType.secretChatId)) {
                return true;
            }
            if (this.hasPositiveId(chatType.basic_group_id) ||
                this.hasPositiveId(chatType.basicGroupId) ||
                this.hasPositiveId(chatType.supergroup_id) ||
                this.hasPositiveId(chatType.supergroupId) ||
                this.hasPositiveId(chatType.channel_id) ||
                this.hasPositiveId(chatType.channelId)) {
                return false;
            }
        }
        return undefined;
    }
    hasPositiveId(value) {
        if (typeof value === "number") {
            return Number.isFinite(value) && value > 0;
        }
        if (typeof value === "bigint") {
            return value > 0n;
        }
        if (typeof value === "string") {
            const parsed = Number(value);
            return Number.isFinite(parsed) && parsed > 0;
        }
        return false;
    }
    emit(sessionId, type, payload) {
        this.bus.emit({
            type,
            sessionId,
            payload,
            ts: Date.now(),
        });
    }
    async preloadChats(session, listType, attempts) {
        for (let index = 0; index < attempts; index += 1) {
            try {
                await session.client.invoke({
                    _: "loadChats",
                    chat_list: {
                        _: listType,
                    },
                    limit: 100,
                });
            }
            catch (error) {
                const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
                if (message.includes("chat list is empty")) {
                    break;
                }
                if (message.includes("flood") || message.includes("too many requests")) {
                    break;
                }
            }
        }
    }
    readTdType(entity) {
        if (!entity || typeof entity !== "object") {
            return undefined;
        }
        if (typeof entity._ === "string") {
            return entity._;
        }
        if (typeof entity["@type"] === "string") {
            return entity["@type"];
        }
        if (typeof entity.type === "string") {
            return entity.type;
        }
        return undefined;
    }
    mustGetSession(sessionId) {
        const session = this.sessions.get(sessionId);
        if (!session) {
            throw new Error(`Unknown session ${sessionId}`);
        }
        return session;
    }
}
