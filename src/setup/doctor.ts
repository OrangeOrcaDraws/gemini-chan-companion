import { childEnvironment, resolveAgy } from '../backends/agyIsolation.mjs';
import { instanceRoot, InstanceStore } from '../state/instanceStore.js';
import { SecretStore, secretDirectory } from '../state/secretStore.js';
import { manageService } from './osService.js';

export function supportedNode(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return Boolean(match && (Number(match[1]) > 22 || Number(match[1]) === 22 && Number(match[2]) >= 14));
}

export async function doctor(dataDir?: string, options: {
  vault?: Pick<SecretStore, 'verifyPermissions'>;
  serviceStatus?: () => ReturnType<typeof manageService>;
} = {}): Promise<string> {
  const root = instanceRoot(dataDir);
  const vault = options.vault ?? new SecretStore(secretDirectory(root));
  const version = process.versions.node;
  const agy = await resolveAgy(undefined, childEnvironment()).then(() => 'found on this computer', () => 'not found');
  const service = await (options.serviceStatus?.() ?? manageService('status', root)).catch(() => 'unavailable');
  let owner = 'unavailable';
  let permissions = 'unavailable';
  try {
    const { engine, bot, bound } = InstanceStore.inspect(root);
    owner = bound ? 'paired' : 'unpaired';
    const refs = [bot?.tokenRef, engine?.backend === 'gemini-api' ? engine.keyRef : undefined]
      .filter((ref): ref is string => Boolean(ref));
    permissions = 'not configured';
    if (refs.length) {
      permissions = 'check failed';
      refs.forEach((ref) => vault.verifyPermissions(ref));
      permissions = 'private';
    }
  } catch {
    // Paths, references and errors may contain private material.
  }
  return [
    `Node.js ${version}: ${supportedNode(version) ? 'supported' : 'needs 22.14.0 or newer'}`,
    `Antigravity CLI: ${agy}`,
    `Credential permissions: ${permissions}`,
    `Owner: ${owner}`,
    `Background service: ${service}`,
  ].join('\n');
}
