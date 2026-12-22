import { readTopicResourceFromRelay } from "./contract.js";

export function exampleReadTopicResource(...args: Parameters<typeof readTopicResourceFromRelay>) {
  return readTopicResourceFromRelay(...args);
}
