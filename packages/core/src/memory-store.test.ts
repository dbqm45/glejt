import { MemoryStore } from "./memory-store.js";
import { storeSuite } from "./testing/store-suite.js";

storeSuite("memory store", () => Promise.resolve(new MemoryStore()));
