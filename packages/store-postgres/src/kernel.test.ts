import { describe } from "vitest";
import { approvalSuite } from "../../core/src/testing/approval-suite.js";
import { kernelSuite } from "../../core/src/testing/kernel-suite.js";
import { databaseAvailable, testDatabase } from "./testing/database.js";

// The same scenarios the in-memory store passes, on a real database.
describe.skipIf(!databaseAvailable())("kernel on PostgreSQL", () => {
  const database = testDatabase();

  kernelSuite("postgres", database.makeStore, { propertyRuns: 25 });
  approvalSuite("postgres", database.makeStore, database.reopen);
});
