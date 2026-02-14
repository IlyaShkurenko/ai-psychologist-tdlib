import { EventEmitter } from "node:events";
export class SessionEventBus {
    emitters = new Map();
    emit(event) {
        const emitter = this.emitters.get(event.sessionId);
        if (!emitter) {
            return;
        }
        emitter.emit("event", event);
    }
    subscribe(sessionId, listener) {
        const emitter = this.getOrCreate(sessionId);
        emitter.on("event", listener);
        return () => {
            emitter.off("event", listener);
        };
    }
    clear(sessionId) {
        const emitter = this.emitters.get(sessionId);
        if (emitter) {
            emitter.removeAllListeners();
            this.emitters.delete(sessionId);
        }
    }
    getOrCreate(sessionId) {
        const existing = this.emitters.get(sessionId);
        if (existing) {
            return existing;
        }
        const emitter = new EventEmitter();
        this.emitters.set(sessionId, emitter);
        return emitter;
    }
}
