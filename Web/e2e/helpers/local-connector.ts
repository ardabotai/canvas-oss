export type ConnectorFetcher = (
  url: string | URL | Request,
  options?: RequestInit,
) => Promise<Response>;

export type CastSession = {
  value: any;
  close: () => void;
};

export type ConnectorOptions = {
  store: { value: any; save: () => void };
  origin?: string;
  fetcher?: ConnectorFetcher;
  cast?: (input: any) => Promise<CastSession>;
};

export type LocalConnector = {
  discover: () => Promise<unknown>;
  connect: (
    id: string,
    confirmed: boolean,
  ) => Promise<{ canvas: { revision: number }; [key: string]: any }>;
  command: (
    id: string,
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ ok: boolean; result?: any; [key: string]: any }>;
};

export type LocalConnectorConstructor = new (
  options?: ConnectorOptions,
) => LocalConnector;

/** Node LocalConnector was removed. Product path is native nova-cast. */
export async function loadLocalConnector(): Promise<LocalConnectorConstructor> {
  throw new Error(
    "Node LocalConnector was removed. Use the nova-cast binary for CLI/MCP e2e.",
  );
}
