import { mkdir, readFile, writeFile } from "node:fs/promises";
import { exportJWK, exportPKCS8, generateKeyPair, importPKCS8, SignJWT } from "jose";

// A stand-in for the company's login system. A real one (Auth0, Entra ID,
// Keycloak, ...) signs a token after the person has logged in. This one signs
// a token for whoever you name, which is fine for a demonstration and nowhere
// else. Glejt is the same either way: it believes the signature, not the caller.

export const ISSUER = "https://login.example-shop.test/";
/** Tokens the assistant holds while it helps a customer. */
export const ASSISTANT_DOOR = "shop-assistant";
/** Tokens staff hold when they approve requests or check the record. */
export const STAFF_DOOR = "shop-staff";
/** The application the assistant runs in, as the login system knows it. */
export const ASSISTANT_APP = "support-assistant-app";

export const PEOPLE = {
  anna: { id: "cus_anna", shop: "shop_north", staff: false, permissions: ["refund:create"] },
  bartek: { id: "cus_bartek", shop: "shop_north", staff: false, permissions: ["refund:create"] },
  zofia: { id: "cus_zofia", shop: "shop_south", staff: false, permissions: ["refund:create"] },
  // Marta leads the support team: she may approve large refunds.
  marta: { id: "emp_marta", shop: "shop_north", staff: true, permissions: ["refund:approve"] },
  // Olga audits: she may read the record of everything that happened.
  olga: { id: "emp_olga", shop: "shop_north", staff: true, permissions: ["glejt:audit"] },
} as const;

export type Person = keyof typeof PEOPLE;

export function isPerson(name: string): name is Person {
  return Object.hasOwn(PEOPLE, name);
}

export interface LoginSystem {
  /** A token as the named person would get after logging in. Valid for ten minutes unless told otherwise. */
  tokenFor(person: Person, validFor?: string): Promise<string>;
}

/** Opens the login system kept in a directory, creating its signing key on first use. */
export async function loginSystem(directory: string): Promise<LoginSystem> {
  await mkdir(directory, { recursive: true });
  const keyFile = `${directory}/login-system-private-key.pem`;
  let pem: string;
  try {
    pem = await readFile(keyFile, "utf8");
  } catch {
    const pair = await generateKeyPair("ES256", { extractable: true });
    pem = await exportPKCS8(pair.privateKey);
    await writeFile(keyFile, pem, { mode: 0o600 });
    // The public half is all Glejt ever sees.
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "login-1", alg: "ES256", use: "sig" };
    await writeFile(`${directory}/login-system-public-keys.json`, JSON.stringify({ keys: [jwk] }));
  }
  const key = await importPKCS8(pem, "ES256");

  return {
    tokenFor: (person, validFor = "10m") => {
      const { id, shop, staff, permissions } = PEOPLE[person];
      return new SignJWT({
        tenant_id: shop,
        permissions: [...permissions],
        ...(!staff && { client_id: ASSISTANT_APP }),
      })
        .setProtectedHeader({ alg: "ES256", kid: "login-1" })
        .setIssuer(ISSUER)
        .setAudience(staff ? STAFF_DOOR : ASSISTANT_DOOR)
        .setSubject(id)
        .setExpirationTime(validFor)
        .sign(key);
    },
  };
}
