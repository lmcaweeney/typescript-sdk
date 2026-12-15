import { type Client, type Config, createClient as createGeneratedClient } from './generated/client/index.js';

export * from './generated/index.js';
export type { Client } from './generated/client/index.js';

export type ClientConfig = Omit<Config, 'baseUrl'> & {
  /** Required: the SDK has no default environment. */
  baseUrl: string;
};

export const createClient = (config: ClientConfig): Client => createGeneratedClient(config);
