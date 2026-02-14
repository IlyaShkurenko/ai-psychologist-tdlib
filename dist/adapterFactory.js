import path from "node:path";
import { SessionEventBus } from "./eventBus.js";
import { MockTelegramAdapter } from "./mockAdapter.js";
import { TdlibTelegramAdapter } from "./tdlibAdapter.js";
export function createAdapter(config) {
    const bus = new SessionEventBus();
    if (config.mode === "real") {
        if (!config.apiId || !config.apiHash) {
            throw new Error("TDLIB_API_ID and TDLIB_API_HASH are required in real mode");
        }
        return {
            bus,
            adapter: new TdlibTelegramAdapter(bus, {
                apiId: config.apiId,
                apiHash: config.apiHash,
                tdlibPath: config.tdlibPath,
                dataDir: path.resolve(config.tdlibDataDir),
            }),
        };
    }
    return {
        bus,
        adapter: new MockTelegramAdapter(bus),
    };
}
