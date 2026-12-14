import { expect, it } from 'vitest';
import { createKycStorage } from '../../src/infrastructure/adapters/minio-adapter.ts';

const config = {
  KYC_S3_ENDPOINT: 'https://storage.example.invalid', KYC_S3_REGION: 'eu-central-3',
  KYC_S3_ACCESS_KEY: 'test', KYC_S3_SECRET_KEY: 'test',
  MINIO_KYC_BUCKET: 'private-test', MINIO_QUARANTINE_BUCKET: 'private-test',
};

it('uses TLS, path-style keys and the configured signing region', async () => {
  const storage = createKycStorage(config);
  const url = new URL(await storage.getPresignedUrl('private-test', 'kyc/verified/test.png'));
  expect(url.origin).toBe(config.KYC_S3_ENDPOINT);
  expect(url.pathname).toBe('/private-test/kyc/verified/test.png');
  expect(url.searchParams.get('X-Amz-Credential')).toContain('/eu-central-3/s3/');
});

it('refuses cleartext endpoints and incomplete credentials', () => {
  expect(() => createKycStorage({ ...config, KYC_S3_ENDPOINT: 'http://example.invalid' })).toThrow(/HTTPS/);
  expect(() => createKycStorage({ ...config, KYC_S3_SECRET_KEY: '' })).toThrow(/Incomplete/);
});
