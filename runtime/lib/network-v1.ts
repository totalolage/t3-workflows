// Cheap local negative signal only. An assigned interface doesn't establish
// internet access. Check this just before model admission, never on a timer.
import { networkInterfaces } from "node:os";

type Addresses = Record<string, ReadonlyArray<{ internal: boolean; address: string }> | undefined>;
export function hasNetwork(values: Addresses = networkInterfaces()): boolean {
  return Object.values(values).some(entries => entries?.some(({ internal, address }) =>
    !internal && !!address && !/^(?:127\.|169\.254\.|0\.0\.0\.0$|::1?$|fe[89ab][0-9a-f]:)/i.test(address)));
}
