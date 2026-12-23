import { exportJWK, generateKeyPair } from "jose";
import { describe, expect, it } from "vitest";
import { createApp } from "./app.js";
import { defineConfig, type ServerConfig } from "./config.js";
import { refundCapability, Shops, world } from "./testing/world.js";

async function valid(): Promise<ServerConfig> {
  return (await world()).config;
}

describe("checking the configuration", () => {
  it("accepts a complete configuration and returns it unchanged", async () => {
    const config = await valid();

    expect(defineConfig(config)).toBe(config);
  });

  it("refuses the same audience for agents and approvers", async () => {
    const config = await valid();

    expect(() =>
      defineConfig({
        ...config,
        auth: { ...config.auth, approverAudience: config.auth.agentAudience },
      }),
    ).toThrow(/must differ, or a token given to an agent could approve the agent's own requests/);
  });

  it("refuses algorithms that are not public-key signatures", async () => {
    const config = await valid();

    for (const algorithm of ["none", "HS256", "HS512"]) {
      expect(() =>
        defineConfig({ ...config, auth: { ...config.auth, algorithms: [algorithm] } }),
      ).toThrow(new RegExp(`${algorithm} is not accepted`));
    }
    expect(() => defineConfig({ ...config, auth: { ...config.auth, algorithms: [] } })).toThrow(
      /must not be empty/,
    );
  });

  it("refuses private and shared-secret keys where public keys belong", async () => {
    const config = await valid();
    const { privateKey } = await generateKeyPair("ES256", { extractable: true });
    const privateJwk = await exportJWK(privateKey);

    for (const key of [privateJwk, { kty: "oct", k: "c2VjcmV0" }]) {
      expect(() =>
        defineConfig({ ...config, auth: { ...config.auth, jwks: { keys: [key] } } }),
      ).toThrow(/is a secret or private key/);
    }
    expect(() => defineConfig({ ...config, auth: { ...config.auth, jwks: { keys: [] } } })).toThrow(
      /at least one key/,
    );
  });

  it("wants the keys from exactly one place, fetched safely", async () => {
    const config = await valid();
    const { issuer, agentAudience, approverAudience } = config.auth;
    const auth = { issuer, agentAudience, approverAudience };

    expect(() => defineConfig({ ...config, auth })).toThrow(/exactly one of jwksUri and jwks/);
    expect(() =>
      defineConfig({
        ...config,
        auth: { ...config.auth, jwksUri: "https://login.example.com/keys" },
      }),
    ).toThrow(/exactly one of jwksUri and jwks/);
    expect(() =>
      defineConfig({ ...config, auth: { ...auth, jwksUri: "http://login.example.com/keys" } }),
    ).toThrow(/must use https/);
    expect(() => defineConfig({ ...config, auth: { ...auth, jwksUri: "not a url" } })).toThrow(
      /must be a URL/,
    );
    for (const jwksUri of ["https://login.example.com/keys", "http://localhost:8080/keys"]) {
      expect(() => defineConfig({ ...config, auth: { ...auth, jwksUri } })).not.toThrow();
    }
  });

  it("refuses agents it could not tell apart", async () => {
    const config = await valid();
    const [agent] = config.agents;
    if (agent === undefined) throw new Error("the fixture has an agent");

    expect(() => defineConfig({ ...config, agents: [agent, { ...agent, id: "other" }] })).toThrow(
      /client id support-app appears more than once/,
    );
    expect(() => defineConfig({ ...config, agents: [] })).toThrow(/at least one agent/);
    expect(() => defineConfig({ ...config, agents: [{ ...agent, version: "" }] })).toThrow(
      /agents\[0\]\.version is required/,
    );
  });

  it("lists everything that is wrong at once", () => {
    let message = "";
    try {
      defineConfig({ auth: { issuer: "" }, listen: { port: 70_000 } } as unknown as ServerConfig);
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toMatch(/^Invalid Glejt server configuration:/);
    for (const part of [
      "register must be a function",
      "auth.issuer must be a non-empty string",
      "auth.agentAudience must be a non-empty string",
      "auth needs exactly one of jwksUri and jwks",
      "agents must list at least one agent",
      "listen.port must be a port number",
    ]) {
      expect(message).toContain(part);
    }
  });
});

describe("starting from a configuration", () => {
  it("refuses to serve nothing", async () => {
    const config = await valid();

    expect(() => createApp({ ...config, register: () => undefined })).toThrow(
      /registers no capabilities/,
    );
  });

  it("refuses capabilities it cannot offer as tools", async () => {
    const config = await valid();
    const refund = refundCapability(new Shops());

    expect(() =>
      createApp({
        ...config,
        register: (kernel) => {
          kernel.register({ ...refund, name: "glejt.refund" }, { params: { autoApproveUpTo: 1 } });
        },
      }),
    ).toThrow(/reserved/);
  });

  it("warns when nothing would survive a restart or be signed", async () => {
    const { logs, config } = await world();
    const { auth, agents, register } = config;
    const quiet: typeof logs = [];

    createApp({ auth, agents, register, log: (entry) => quiet.push(entry) });

    expect(logs.map((entry) => entry.message)).toEqual([
      "No ledger signing is configured: the evidence is chained but not signed",
    ]);
    expect(quiet.map((entry) => entry.message)).toEqual([
      "No store is configured: everything is kept in memory and lost when the process stops",
      "No ledger signing is configured: the evidence is chained but not signed",
    ]);
  });
});
