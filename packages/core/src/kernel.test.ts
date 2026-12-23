import { MemoryStore } from "./memory-store.js";
import { kernelSuite } from "./testing/kernel-suite.js";

kernelSuite("memory store", () => Promise.resolve(new MemoryStore()));
