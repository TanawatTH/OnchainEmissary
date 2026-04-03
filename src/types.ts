export interface EventParam {
  name: string;
  type: string;
  indexed: boolean;
}

export interface ContractEvent {
  name: string;
  signature: string;
  topicHash: string;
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
