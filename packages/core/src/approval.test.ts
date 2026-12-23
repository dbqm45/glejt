import { MemoryStore } from "./memory-store.js";
import { approvalSuite } from "./testing/approval-suite.js";

approvalSuite("memory store", () => Promise.resolve(new MemoryStore()));
