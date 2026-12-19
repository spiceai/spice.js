import { EventEmitter } from 'stream';
import type { ServiceError } from '@grpc/grpc-js';

enum DescriptorType {
  UNKNOWN = 0,
  PATH = 1,
  CMD = 2,
}

type FlightDescriptor = {
  type: DescriptorType;
  cmd?: Buffer;
  path?: string[];
};

type Ticket = {
  ticket: Buffer;
};

type Location = {
  uri: string;
};

type FlightEndpoint = {
  ticket: Ticket;
  location: Location[];
};

type FlightInfo = {
  schema: Buffer;
  flightDescriptor: FlightDescriptor;
  endpoint: FlightEndpoint[];
  totalRecords: number;
  totalBytes: number;
};

type FlightData = {
  flightDescriptor?: FlightDescriptor;
  dataHeader: Buffer;
  appMetadata: Buffer;
  dataBody: Buffer;
};

type FlightStatus = {
  code: number;
  details: string;
};

type Action = {
  type: string;
  body: Buffer;
};

type Result = {
  body: Buffer;
};

type PutResult = {
  appMetadata: Buffer;
};

/** The bidirectional stream a DoPut call opens. */
type PutStream = {
  on(event: 'data', callback: (result: PutResult) => void): void;
  on(event: 'error', callback: (err: ServiceError) => void): void;
  on(event: 'end', callback: () => void): void;
  write: (data: FlightData) => void;
  end: () => void;
};

type FlightClient = {
  DoGet: (ticket: Ticket) => EventEmitter;
  GetFlightInfo: (
    descriptor: FlightDescriptor,
    callback: (err: ServiceError | null, result: FlightInfo) => void,
  ) => void;
  DoAction: (action: Action) => EventEmitter;
  DoPut: () => PutStream;
  close: () => void;
};

const getIpcMessage = (flightData: FlightData): Buffer => {
  const headerBuffer = Buffer.alloc(4);
  headerBuffer.writeUInt32LE(flightData.dataHeader.length, 0);

  return Buffer.concat([
    headerBuffer,
    flightData.dataHeader,
    flightData.dataBody,
  ]);
};

export {
  FlightClient,
  FlightData,
  FlightStatus,
  FlightInfo,
  FlightDescriptor,
  DescriptorType,
  Ticket,
  Action,
  Result,
  PutResult,
  getIpcMessage,
};
