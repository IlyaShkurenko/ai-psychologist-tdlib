export class MockTelegramAdapter {
    bus;
    sessions = new Map();
    constructor(bus) {
        this.bus = bus;
    }
    async createSession(sessionId) {
        const now = Date.now();
        const mockSession = {
            info: {
                sessionId,
                authState: "wait_phone_number",
                createdAt: now,
            },
            chats: [
                {
                    id: 1,
                    title: "Alex",
                    unreadCount: 1,
                    lastMessageSnippet: "Can we talk later?",
                    lastMessageTs: now - 1000 * 60 * 70,
                    isPrivate: true,
                },
                {
                    id: 2,
                    title: "Team Chat",
                    unreadCount: 0,
                    lastMessageSnippet: "Release moved to Friday",
                    lastMessageTs: now - 1000 * 60 * 60 * 8,
                    isPrivate: false,
                },
            ],
            messagesByChatId: new Map([
                [
                    1,
                    [
                        {
                            id: 101,
                            chatId: 1,
                            senderLabel: "Other",
                            senderId: 10,
                            text: "Hey, are you free tonight?",
                            timestamp: now - 1000 * 60 * 90,
                        },
                        {
                            id: 102,
                            chatId: 1,
                            senderLabel: "Me",
                            senderId: 11,
                            text: "I can be. What happened?",
                            timestamp: now - 1000 * 60 * 80,
                        },
                        {
                            id: 103,
                            chatId: 1,
                            senderLabel: "Other",
                            senderId: 10,
                            text: "Can we talk later?",
                            timestamp: now - 1000 * 60 * 70,
                        },
                    ],
                ],
                [
                    2,
                    [
                        {
                            id: 201,
                            chatId: 2,
                            senderLabel: "Other",
                            senderId: 25,
                            text: "Release moved to Friday",
                            timestamp: now - 1000 * 60 * 60 * 10,
                        },
                        {
                            id: 202,
                            chatId: 2,
                            senderLabel: "Me",
                            senderId: 11,
                            text: "Noted, I will update the backlog.",
                            timestamp: now - 1000 * 60 * 60 * 8,
                        },
                    ],
                ],
            ]),
        };
        this.sessions.set(sessionId, mockSession);
        this.emit(sessionId, "auth_state", { authState: "wait_phone_number" });
    }
    async destroySession(sessionId) {
        this.sessions.delete(sessionId);
        this.bus.clear(sessionId);
    }
    getSessionInfo(sessionId) {
        const session = this.mustGetSession(sessionId);
        return session.info;
    }
    async startQrAuthentication(sessionId) {
        const session = this.mustGetSession(sessionId);
        session.info.authState = "wait_other_device_confirmation";
        session.info.qrLink = `tg://login?token=mock-${Date.now()}`;
        this.emit(sessionId, "auth_state", {
            authState: "wait_other_device_confirmation",
            qrLink: session.info.qrLink,
        });
        setTimeout(() => {
            const stillExists = this.sessions.get(sessionId);
            if (!stillExists) {
                return;
            }
            stillExists.info.authState = "ready";
            stillExists.info.qrLink = undefined;
            this.emit(sessionId, "auth_state", { authState: "ready" });
            this.emit(sessionId, "chats_updated", { chats: this.visibleChats(stillExists) });
        }, 2500).unref();
    }
    async setPhoneNumber(sessionId, phoneNumber) {
        if (!phoneNumber.startsWith("+")) {
            throw new Error("Phone number must start with + in mock mode");
        }
        const session = this.mustGetSession(sessionId);
        session.info.authState = "wait_code";
        session.info.qrLink = undefined;
        this.emit(sessionId, "auth_state", { authState: "wait_code" });
    }
    async submitCode(sessionId, code) {
        const session = this.mustGetSession(sessionId);
        if (code === "00000") {
            session.info.authState = "wait_password";
            session.info.qrLink = undefined;
            this.emit(sessionId, "auth_state", { authState: "wait_password" });
            return;
        }
        if (code.length < 4) {
            throw new Error("Invalid code in mock mode");
        }
        session.info.authState = "ready";
        session.info.qrLink = undefined;
        this.emit(sessionId, "auth_state", { authState: "ready" });
        this.emit(sessionId, "chats_updated", { chats: this.visibleChats(session) });
    }
    async submitPassword(sessionId, password) {
        const session = this.mustGetSession(sessionId);
        if (!password) {
            throw new Error("Password required in mock mode");
        }
        session.info.authState = "ready";
        session.info.qrLink = undefined;
        this.emit(sessionId, "auth_state", { authState: "ready" });
        this.emit(sessionId, "chats_updated", { chats: this.visibleChats(session) });
    }
    async listChats(sessionId, limit = 100) {
        const session = this.mustGetSession(sessionId);
        return session.chats
            .filter((chat) => chat.isPrivate)
            .sort((a, b) => (b.lastMessageTs ?? 0) - (a.lastMessageTs ?? 0))
            .slice(0, limit);
    }
    async getChatHistory(sessionId, chatId, limit, fromMessageId) {
        const messages = [...this.mustGetMessages(sessionId, chatId)].sort((a, b) => b.id - a.id);
        const filtered = fromMessageId
            ? messages.filter((message) => message.id < fromMessageId)
            : messages;
        const result = filtered.slice(0, limit).sort((a, b) => a.timestamp - b.timestamp);
        this.emit(sessionId, "history_loaded", { chatId, count: result.length });
        return result;
    }
    async getChatHistoryByDate(sessionId, chatId, range) {
        const result = this.mustGetMessages(sessionId, chatId)
            .filter((message) => message.timestamp >= range.startTs && message.timestamp <= range.endTs)
            .sort((a, b) => a.timestamp - b.timestamp);
        this.emit(sessionId, "history_loaded", { chatId, count: result.length, mode: "range" });
        return result;
    }
    async getMessagesByIds(sessionId, chatId, ids) {
        const idSet = new Set(ids);
        return this.mustGetMessages(sessionId, chatId)
            .filter((message) => idSet.has(message.id))
            .sort((a, b) => a.timestamp - b.timestamp);
    }
    subscribe(sessionId, listener) {
        return this.bus.subscribe(sessionId, listener);
    }
    emit(sessionId, type, payload) {
        this.bus.emit({
            type,
            sessionId,
            payload,
            ts: Date.now(),
        });
    }
    mustGetSession(sessionId) {
        const session = this.sessions.get(sessionId);
        if (!session) {
            throw new Error(`Unknown session ${sessionId}`);
        }
        return session;
    }
    mustGetMessages(sessionId, chatId) {
        const session = this.mustGetSession(sessionId);
        const messages = session.messagesByChatId.get(chatId);
        if (!messages) {
            throw new Error(`Unknown chat ${chatId}`);
        }
        return messages;
    }
    visibleChats(session) {
        return session.chats
            .filter((chat) => chat.isPrivate)
            .sort((a, b) => (b.lastMessageTs ?? 0) - (a.lastMessageTs ?? 0));
    }
}
