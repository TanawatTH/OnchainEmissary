export interface EventParam {
  name: string;
  type: string;
  indexed: boolean;
}

export interface ContractEvent {
  name: string;
  signature: string;
  // M1-E: null for anonymous events. Anonymous events don't emit keccak256
  // of the signature as topic0 — they only emit their indexed params (up to
  // 4) as topics. A computed hash would never match a real log, so we expose
  // the fact rather than silently letting subscribers attempt the impossible.
  topicHash: string | null;
  anonymous?: boolean;
  params: EventParam[];
}

export interface ContractInfo {
  address: string;
  isProxy: boolean;
  implementationAddress: string | null;
  // the address whose ABI we actually parsed (implementation if proxy, otherwise same as address)
  resolvedAddress: string;
  events: ContractEvent[];
}

export interface ArbiscanAbiResponse {
  status: string;
  message: string;
  result: string;
}
