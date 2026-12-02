import type { AppConfig } from '../../types';

const VOLCENGINE_LIBRARY_REFS = [
  'secret:provider/volcengine/asset-library/access-key',
  'secret:provider/volcengine/asset-library/secret-key',
];
export const IMAGE_HOSTING_CREDENTIAL_REF = /^secret:image-host\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export const VOLCENGINE_TOS_CREDENTIAL_REF = /^secret:provider\/volcengine\/tos\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function isManagedUploadSecretRef(ref: string): boolean {
  return IMAGE_HOSTING_CREDENTIAL_REF.test(ref) || VOLCENGINE_TOS_CREDENTIAL_REF.test(ref) || VOLCENGINE_LIBRARY_REFS.includes(ref);
}

export function uploadSecretRefs(raw: unknown): Set<string> {
  const config = raw as Partial<AppConfig> | null;
  const refs = new Set<string>();
  const add = (ref: string | undefined, pattern: RegExp) => {
    if (typeof ref === 'string' && pattern.test(ref)) refs.add(ref);
  };
  for (const [id, provider] of Object.entries(config?.providers ?? {})) {
    add(provider?.imageHosting?.credentialRef, IMAGE_HOSTING_CREDENTIAL_REF);
    add(provider?.tosUpload?.credentialRef, VOLCENGINE_TOS_CREDENTIAL_REF);
    if ((provider?.catalogId || id) === 'volcengine') {
      for (const ref of VOLCENGINE_LIBRARY_REFS) refs.add(ref);
    }
  }
  for (const hosting of Object.values(config?.imageHosting?.configs ?? {})) add(hosting?.credentialRef, IMAGE_HOSTING_CREDENTIAL_REF);
  return refs;
}
