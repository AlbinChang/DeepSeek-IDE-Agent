import { createCsvWorkerMessageHandler } from './csvParserProtocol';
import type { CsvWorkerRequest, CsvWorkerResponse } from './csvParserClient';

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<CsvWorkerRequest>) => void) | null;
  postMessage(message: CsvWorkerResponse): void;
};

workerScope.onmessage = createCsvWorkerMessageHandler((message) => {
  workerScope.postMessage(message);
});
